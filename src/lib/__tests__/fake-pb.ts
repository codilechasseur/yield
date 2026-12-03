/**
 * An in-memory stand-in for the PocketBase SDK client, for unit tests of code
 * that queries several collections. It evaluates real filter strings (built
 * with the SDK's own `pb.filter`), sorts, paginates, expands relations and
 * back-relations, enforces unique fields and returns 404s like the server.
 *
 * Supported filter syntax: `=`, `!=`, `<`, `<=`, `>`, `>=`, `~`, `!~`, `&&`,
 * `||`, parentheses, quoted strings, numbers, true/false/null, and dotted
 * relation paths such as `client.name`.
 */
import PocketBase from 'pocketbase';

type Rec = Record<string, unknown> & { id: string };
type Store = Record<string, Rec[]>;

/** Relation fields per collection: field → target collection. */
const RELATIONS: Record<string, Record<string, string>> = {
	invoices: { client: 'clients' },
	invoice_items: { invoice: 'invoices' },
	invoice_logs: { invoice: 'invoices' },
	contacts: { client: 'clients' },
	oauth_grants: { client: 'oauth_clients' }
};

const UNIQUE: Record<string, string[]> = {
	invoices: ['number'],
	oauth_grants: ['access_hash', 'refresh_hash']
};

const DATE_FIELDS = new Set(['issue_date', 'due_date', 'occurred_at']);

const sdk = new PocketBase('http://127.0.0.1:1');

export function notFound(): Error {
	return Object.assign(new Error("The requested resource wasn't found."), { status: 404, response: { data: {} } });
}

function notUnique(field: string): Error {
	return Object.assign(new Error('Failed to create record.'), {
		status: 400,
		response: { data: { [field]: { code: 'validation_not_unique', message: 'Value must be unique.' } } }
	});
}

/** PocketBase's stored date format. */
function pbDate(value: unknown): unknown {
	if (typeof value !== 'string' || value === '') return value;
	if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value} 00:00:00.000Z`;
	return value.replace('T', ' ');
}

// ── Filter evaluation ────────────────────────────────────────────────────────

type Token =
	| { kind: 'op'; value: string }
	| { kind: 'paren'; value: '(' | ')' }
	| { kind: 'logic'; value: '&&' | '||' }
	| { kind: 'value'; value: unknown }
	| { kind: 'field'; value: string };

function tokenize(src: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < src.length) {
		const c = src[i];
		if (/\s/.test(c)) {
			i++;
		} else if (c === '(' || c === ')') {
			tokens.push({ kind: 'paren', value: c });
			i++;
		} else if (src.startsWith('&&', i) || src.startsWith('||', i)) {
			tokens.push({ kind: 'logic', value: src.slice(i, i + 2) as '&&' | '||' });
			i += 2;
		} else if (/^(!=|>=|<=|!~|=|<|>|~)/.test(src.slice(i))) {
			const op = src.slice(i).match(/^(!=|>=|<=|!~|=|<|>|~)/)![0];
			tokens.push({ kind: 'op', value: op });
			i += op.length;
		} else if (c === "'" || c === '"') {
			let out = '';
			i++;
			while (i < src.length && src[i] !== c) {
				if (src[i] === '\\' && i + 1 < src.length) i++;
				out += src[i++];
			}
			i++;
			tokens.push({ kind: 'value', value: out });
		} else if (/[-\d]/.test(c)) {
			const num = src.slice(i).match(/^-?\d+(\.\d+)?/)![0];
			tokens.push({ kind: 'value', value: Number(num) });
			i += num.length;
		} else {
			const word = src.slice(i).match(/^[A-Za-z_][A-Za-z0-9_.]*/)?.[0];
			if (!word) throw new Error(`fake-pb: can't parse filter at "${src.slice(i)}"`);
			if (word === 'true' || word === 'false') tokens.push({ kind: 'value', value: word === 'true' });
			else if (word === 'null') tokens.push({ kind: 'value', value: '' });
			else tokens.push({ kind: 'field', value: word });
			i += word.length;
		}
	}
	return tokens;
}

function compare(a: unknown, op: string, b: unknown): boolean {
	const norm = (v: unknown) => (v === undefined || v === null ? '' : v);
	const x = norm(a);
	const y = norm(b);
	switch (op) {
		case '=':
			return typeof x === typeof y ? x === y : String(x) === String(y);
		case '!=':
			return !compare(a, '=', b);
		case '~':
			return String(x).toLowerCase().includes(String(y).toLowerCase());
		case '!~':
			return !compare(a, '~', b);
		default: {
			const [l, r] = typeof x === 'number' && typeof y === 'number' ? [x, y] : [String(x), String(y)];
			if (op === '<') return l < r;
			if (op === '<=') return l <= r;
			if (op === '>') return l > r;
			return l >= r;
		}
	}
}

// ── The fake ─────────────────────────────────────────────────────────────────

export interface FakeCall {
	collection: string;
	method: string;
	args: unknown[];
}

export class FakePocketBase {
	readonly store: Store = {};
	readonly calls: FakeCall[] = [];
	/** Errors to throw from `collection.method`, keyed "collection.method". */
	readonly failures = new Map<string, Error>();
	private seq = 0;

	constructor(seed: Store = {}) {
		for (const [name, records] of Object.entries(seed)) {
			this.store[name] = records.map((r) => ({ ...r }));
		}
	}

	filter(raw: string, params?: Record<string, unknown>): string {
		return sdk.filter(raw, params);
	}

	autoCancellation(): void {
		/* no-op */
	}

	/** The stored records of a collection (live, for assertions). */
	records(name: string): Rec[] {
		return (this.store[name] ??= []);
	}

	/** Make `collection.method` throw `error` until cleared. */
	fail(collection: string, method: string, error: Error = new Error('db down')): void {
		this.failures.set(`${collection}.${method}`, error);
	}

	asPb(): PocketBase {
		return this as unknown as PocketBase;
	}

	private resolve(collection: string, record: Rec, path: string): unknown {
		const [head, ...rest] = path.split('.');
		const value = record[head];
		if (rest.length === 0) return value;
		const target = RELATIONS[collection]?.[head];
		if (!target || typeof value !== 'string') return undefined;
		const related = this.records(target).find((r) => r.id === value);
		return related ? this.resolve(target, related, rest.join('.')) : undefined;
	}

	private matches(collection: string, record: Rec, filter: string | undefined): boolean {
		if (!filter || !filter.trim()) return true;
		const tokens = tokenize(filter);
		let pos = 0;
		const operand = (t: Token): unknown => (t.kind === 'field' ? this.resolve(collection, record, t.value) : t.value);

		const primary = (): boolean => {
			const t = tokens[pos];
			if (t.kind === 'paren' && t.value === '(') {
				pos++;
				const v = expr();
				pos++; // ')'
				return v;
			}
			const left = tokens[pos++];
			const op = tokens[pos++];
			const right = tokens[pos++];
			if (op?.kind !== 'op' || !right) throw new Error(`fake-pb: bad comparison in "${filter}"`);
			return compare(operand(left), op.value, operand(right));
		};
		const and = (): boolean => {
			let v = primary();
			while (tokens[pos]?.kind === 'logic' && tokens[pos].value === '&&') {
				pos++;
				const r = primary();
				v = v && r;
			}
			return v;
		};
		const expr = (): boolean => {
			let v = and();
			while (tokens[pos]?.kind === 'logic' && tokens[pos].value === '||') {
				pos++;
				const r = and();
				v = v || r;
			}
			return v;
		};
		return expr();
	}

	private sorted(records: Rec[], sort: string | undefined): Rec[] {
		if (!sort) return records;
		const keys = sort.split(',').map((k) => k.trim()).filter(Boolean);
		return [...records].sort((a, b) => {
			for (const key of keys) {
				const desc = key.startsWith('-');
				const field = desc ? key.slice(1) : key;
				const x = (a[field] ?? '') as string | number;
				const y = (b[field] ?? '') as string | number;
				if (x < y) return desc ? 1 : -1;
				if (x > y) return desc ? -1 : 1;
			}
			return 0;
		});
	}

	private expanded(collection: string, record: Rec, expand: string | undefined): Rec {
		const copy = structuredClone(record);
		if (!expand) return copy;
		const out: Record<string, unknown> = {};
		for (const key of expand.split(',').map((k) => k.trim())) {
			const via = key.match(/^(\w+)_via_(\w+)$/);
			if (via) {
				const children = this.records(via[1]).filter((r) => r[via[2]] === record.id);
				if (children.length) out[key] = structuredClone(children);
			} else {
				const target = RELATIONS[collection]?.[key];
				const related = target && this.records(target).find((r) => r.id === record[key]);
				if (related) out[key] = structuredClone(related);
			}
		}
		if (Object.keys(out).length) copy.expand = out;
		return copy;
	}

	private checkUnique(collection: string, data: Record<string, unknown>, selfId?: string): void {
		for (const field of UNIQUE[collection] ?? []) {
			const value = data[field];
			if (value === undefined || value === '') continue;
			if (this.records(collection).some((r) => r.id !== selfId && r[field] === value)) throw notUnique(field);
		}
	}

	collection(name: string) {
		const call = (method: string, args: unknown[]) => {
			this.calls.push({ collection: name, method, args });
			const failure = this.failures.get(`${name}.${method}`);
			if (failure) throw failure;
		};
		const list = (opts: { filter?: string; sort?: string } = {}) =>
			this.sorted(
				this.records(name).filter((r) => this.matches(name, r, opts.filter)),
				opts.sort
			);
		const now = () => new Date(Date.now()).toISOString().replace('T', ' ');

		return {
			getOne: async (id: string, opts: { expand?: string } = {}) => {
				call('getOne', [id, opts]);
				const record = this.records(name).find((r) => r.id === id);
				if (!record) throw notFound();
				return this.expanded(name, record, opts.expand);
			},
			getList: async (page = 1, perPage = 30, opts: { filter?: string; sort?: string; expand?: string } = {}) => {
				call('getList', [page, perPage, opts]);
				const all = list(opts);
				return {
					page,
					perPage,
					totalItems: all.length,
					totalPages: Math.ceil(all.length / perPage),
					items: all.slice((page - 1) * perPage, page * perPage).map((r) => this.expanded(name, r, opts.expand))
				};
			},
			getFullList: async (opts: { filter?: string; sort?: string; expand?: string } = {}) => {
				call('getFullList', [opts]);
				return list(opts).map((r) => this.expanded(name, r, opts.expand));
			},
			getFirstListItem: async (filter: string, opts: { sort?: string; expand?: string } = {}) => {
				call('getFirstListItem', [filter, opts]);
				const [first] = list({ ...opts, filter });
				if (!first) throw notFound();
				return this.expanded(name, first, opts.expand);
			},
			create: async (data: Record<string, unknown>) => {
				call('create', [data]);
				this.checkUnique(name, data);
				const id = typeof data.id === 'string' ? data.id : `r${String(++this.seq).padStart(14, '0')}`;
				const record: Rec = { ...structuredClone(data), id, created: now(), updated: now() };
				for (const f of DATE_FIELDS) if (f in record) record[f] = pbDate(record[f]);
				this.records(name).push(record);
				return structuredClone(record);
			},
			update: async (id: string, data: Record<string, unknown>) => {
				call('update', [id, data]);
				const record = this.records(name).find((r) => r.id === id);
				if (!record) throw notFound();
				this.checkUnique(name, data, id);
				Object.assign(record, structuredClone(data), { updated: now() });
				for (const f of DATE_FIELDS) if (f in data) record[f] = pbDate(record[f]);
				return structuredClone(record);
			},
			delete: async (id: string) => {
				call('delete', [id]);
				const records = this.records(name);
				const index = records.findIndex((r) => r.id === id);
				if (index < 0) throw notFound();
				records.splice(index, 1);
				return true;
			}
		};
	}
}
