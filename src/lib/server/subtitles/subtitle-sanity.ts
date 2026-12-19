/**
 * Content checks run on a downloaded subtitle before it is saved.
 *
 * - `checkRuntimeFit` rejects subtitles whose dialogue span can't belong to
 *   this video: longer than the video, or far shorter (made for a shorter
 *   cut). The span (first cue start to last cue end) is used instead of the
 *   absolute end time so that a plain offset, which sync fixes, isn't
 *   mistaken for a different cut.
 * - `mergeStackedSrtCues` joins SRT cues that are shown at the same time.
 *   Players stack simultaneous cues with the later one on top, so a caption
 *   split across two cues reads with its halves swapped.
 */

import { parseSubtitleToCues } from './sync/parsers.js';
import type { SubtitleFormat } from './types';

/**
 * Thrown when a downloaded subtitle can't belong to the video (made for a
 * different cut). Automatic acquisition catches it and tries the next
 * candidate.
 */
export class SubtitleMismatchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SubtitleMismatchError';
	}
}

/** A subtitle may run this far past the video's length (rounding, credits). */
const MAX_OVERRUN_MS = 60_000;
/** Shorter-cut detection: the span must be this much shorter than the video ... */
const MIN_SHORTFALL_MS = 20 * 60_000;
/** ... and cover less than this share of it. */
const MAX_SHORT_RATIO = 0.85;

export interface RuntimeFit {
	ok: boolean;
	reason?: string;
	spanMs?: number;
}

function minutes(ms: number): string {
	return `${Math.round(ms / 60_000)} min`;
}

/**
 * Decide whether a subtitle's dialogue span fits a video of `runtimeSec`.
 * Returns ok when the runtime or the cues are unknown.
 */
export function checkRuntimeFit(
	text: string,
	format: SubtitleFormat,
	runtimeSec: number | null | undefined
): RuntimeFit {
	if (!runtimeSec || runtimeSec <= 0) return { ok: true };
	if (format !== 'srt' && format !== 'vtt' && format !== 'ass' && format !== 'ssa') {
		return { ok: true };
	}

	let cues;
	try {
		cues = parseSubtitleToCues(text, format === 'ssa' ? 'ass' : format);
	} catch {
		return { ok: true };
	}
	if (cues.length < 20) return { ok: true };

	let first = Infinity;
	let last = 0;
	for (const cue of cues) {
		if (cue.startTime < first) first = cue.startTime;
		if (cue.endTime > last) last = cue.endTime;
	}
	const spanMs = last - first;
	const runtimeMs = runtimeSec * 1000;

	if (spanMs > runtimeMs + MAX_OVERRUN_MS) {
		return {
			ok: false,
			spanMs,
			reason: `subtitle dialogue spans ${minutes(spanMs)} but the video is ${minutes(runtimeMs)} long (made for a longer cut)`
		};
	}

	if (runtimeMs - spanMs > MIN_SHORTFALL_MS && spanMs < runtimeMs * MAX_SHORT_RATIO) {
		return {
			ok: false,
			spanMs,
			reason: `subtitle dialogue spans only ${minutes(spanMs)} of a ${minutes(runtimeMs)} video (made for a shorter cut)`
		};
	}

	return { ok: true, spanMs };
}

interface Cue {
	start: number;
	end: number;
	text: string;
}

const SRT_TIMING_RE =
	/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})/;

function toMs(h: string, m: string, s: string, ms: string): number {
	return +h * 3_600_000 + +m * 60_000 + +s * 1000 + +ms;
}

function fmt(ms: number): string {
	const h = Math.floor(ms / 3_600_000);
	const m = Math.floor((ms % 3_600_000) / 60_000);
	const s = Math.floor((ms % 60_000) / 1000);
	const r = ms % 1000;
	const p = (n: number, w = 2) => String(n).padStart(w, '0');
	return `${p(h)}:${p(m)}:${p(s)},${p(r, 3)}`;
}

function parseSrt(text: string): Cue[] | null {
	const cues: Cue[] = [];
	const blocks = text
		.replace(/^\uFEFF/, '')
		.trim()
		.split(/\r?\n[ \t]*\r?\n/);
	for (const block of blocks) {
		const lines = block.split(/\r?\n/);
		let i = 0;
		if (/^\d+\s*$/.test(lines[0] ?? '')) i = 1;
		const m = (lines[i] ?? '').trim().match(SRT_TIMING_RE);
		if (!m) return null; // Unexpected layout: leave the file alone.
		cues.push({
			start: toMs(m[1], m[2], m[3], m[4]),
			end: toMs(m[5], m[6], m[7], m[8]),
			text: lines.slice(i + 1).join('\n')
		});
	}
	return cues;
}

/**
 * Two cues are "stacked" when they overlap for at least half of the shorter
 * one. Ordinary back-to-back dialogue (touching or a few ms of overlap) is
 * left alone.
 */
function isStacked(a: Cue, b: Cue): boolean {
	const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
	if (overlap <= 0) return false;
	const shorter = Math.min(a.end - a.start, b.end - b.start);
	return shorter > 0 && overlap >= shorter / 2;
}

export interface StackMergeResult {
	text: string;
	merged: number;
}

/**
 * Merge stacked SRT cues into one cue whose lines keep the file's order.
 * Returns the input untouched (merged = 0) when nothing is stacked or the
 * file doesn't parse cleanly.
 */
export function mergeStackedSrtCues(text: string): StackMergeResult {
	const cues = parseSrt(text);
	if (!cues || cues.length < 2) return { text, merged: 0 };

	// Stable sort by start so file order breaks ties.
	const ordered = cues.map((c, i) => ({ c, i })).sort((a, b) => a.c.start - b.c.start || a.i - b.i);

	const out: Cue[] = [];
	let merged = 0;
	for (const { c } of ordered) {
		const prev = out[out.length - 1];
		if (prev && isStacked(prev, c)) {
			if (c.text.trim() && c.text.trim() !== prev.text.trim()) {
				prev.text = `${prev.text}\n${c.text}`;
			}
			prev.end = Math.max(prev.end, c.end);
			merged++;
		} else {
			out.push({ ...c });
		}
	}

	if (merged === 0) return { text, merged: 0 };

	const body = out
		.map((cue, i) => `${i + 1}\n${fmt(cue.start)} --> ${fmt(cue.end)}\n${cue.text}`)
		.join('\n\n');
	return { text: `${body}\n`, merged };
}
