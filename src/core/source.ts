/**
 * EasyEDA Pro document source (.epcb2 / getDocumentSource()) reader & writer.
 *
 * A source is a sequence of lines, one record per line:
 *   {"type":"LINE","ticket":123,"id":"abc"}||{...body json...}|
 * An empty body (`...||` + `|`) is a tombstone (deleted primitive).
 * A file may hold several documents (SYMBOL / DEVICE / FOOTPRINT library docs
 * followed by the PCB doc); each one starts with a DOCHEAD record.
 */

export interface RecHeader {
	type: string;
	ticket: number;
	id?: unknown;
	[k: string]: unknown;
}

export interface Rec {
	h: RecHeader;
	/** Parsed body, or null for a tombstone. */
	b: any | null;
}

export interface Doc {
	docType: string;
	uuid: string;
	head: Rec;
	/** All records of the document, including the DOCHEAD itself at index 0. */
	recs: Array<Rec>;
}

export function parseRecords(text: string): Array<Rec> {
	const out: Array<Rec> = [];
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line.trim())
			continue;
		const sep = line.indexOf('||');
		if (sep < 0)
			throw new Error(`Bad record at line ${i + 1}: missing "||"`);
		const h = JSON.parse(line.slice(0, sep)) as RecHeader;
		let rest = line.slice(sep + 2);
		if (rest.endsWith('|'))
			rest = rest.slice(0, -1);
		const b = rest.length ? JSON.parse(rest) : null;
		out.push({ h, b });
	}
	return out;
}

export function splitDocs(recs: Array<Rec>): Array<Doc> {
	const docs: Array<Doc> = [];
	let cur: Doc | undefined;
	for (const r of recs) {
		if (r.h.type === 'DOCHEAD') {
			cur = { docType: String(r.b?.docType ?? ''), uuid: String(r.b?.uuid ?? ''), head: r, recs: [r] };
			docs.push(cur);
		}
		else if (cur) {
			cur.recs.push(r);
		}
		else {
			// Records before any DOCHEAD: treat as an anonymous PCB doc fragment.
			cur = { docType: 'PCB', uuid: '', head: { h: { type: 'DOCHEAD', ticket: 0 }, b: { docType: 'PCB' } }, recs: [r] };
			docs.push(cur);
		}
	}
	return docs;
}

export function parseSource(text: string): Array<Doc> {
	return splitDocs(parseRecords(text));
}

export function serializeRec(r: Rec): string {
	return `${JSON.stringify(r.h)}||${r.b === null ? '' : JSON.stringify(r.b)}|`;
}

export function serializeRecs(recs: Array<Rec>): string {
	return `${recs.map(serializeRec).join('\n')}\n`;
}

export function findPcbDoc(docs: Array<Doc>): Doc | undefined {
	return docs.find(d => d.docType === 'PCB');
}

/**
 * Current state of a record list: a later record with the same type and id
 * replaces an earlier one, and a tombstone deletes it. Records without an id
 * are kept as they are (minus tombstones). Order follows the last occurrence.
 */
export function currentRecs(recs: Array<Rec>): Array<Rec> {
	const last = new Map<string, number>();
	recs.forEach((r, i) => {
		if (r.h.id !== undefined && r.h.id !== null)
			last.set(`${r.h.type}\u0000${JSON.stringify(r.h.id)}`, i);
	});
	return recs.filter((r, i) => {
		if (r.b === null)
			return false;
		if (r.h.id === undefined || r.h.id === null)
			return true;
		return last.get(`${r.h.type}\u0000${JSON.stringify(r.h.id)}`) === i;
	});
}

/** Live records of a doc (latest version of each item, no tombstones), excluding DOCHEAD. */
export function liveRecs(doc: Doc): Array<Rec> {
	return currentRecs(doc.recs).filter(r => r.h.type !== 'DOCHEAD');
}

/** Random 16-hex id like the ones EasyEDA uses for primitives. */
export function randomId(rand: () => number = Math.random): string {
	let s = '';
	for (let i = 0; i < 16; i++) s += Math.floor(rand() * 16).toString(16);
	return s;
}

/** Deterministic 16-hex id from a string (FNV-1a 64 built from two 32-bit lanes). */
export function hashId(input: string): string {
	let h1 = 0x811C9DC5;
	let h2 = 0x01000193 ^ 0x5BD1E995;
	for (let i = 0; i < input.length; i++) {
		const c = input.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
		h2 = Math.imul(h2 ^ c, 0x5BD1E995) >>> 0;
		h2 = (h2 ^ (h2 >>> 13)) >>> 0;
	}
	return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}
