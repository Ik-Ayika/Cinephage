import { describe, expect, it } from 'vitest';
import { checkRuntimeFit, mergeStackedSrtCues } from './subtitle-sanity';

function ts(ms: number): string {
	const h = Math.floor(ms / 3600000);
	const m = Math.floor((ms % 3600000) / 60000);
	const s = Math.floor((ms % 60000) / 1000);
	const r = ms % 1000;
	const p = (n: number, w = 2) => String(n).padStart(w, '0');
	return `${p(h)}:${p(m)}:${p(s)},${p(r, 3)}`;
}

/** Build an SRT with `count` cues spread evenly from `startMs` to `endMs`. */
function srt(startMs: number, endMs: number, count = 200): string {
	const step = (endMs - startMs) / (count - 1);
	const out: string[] = [];
	for (let i = 0; i < count; i++) {
		const s = Math.round(startMs + step * i);
		const e = i === count - 1 ? endMs : s + 1500;
		out.push(`${i + 1}\n${ts(s)} --> ${ts(e)}\nLine ${i + 1}`);
	}
	return out.join('\n\n');
}

const MIN = 60_000;

describe('checkRuntimeFit', () => {
	it('accepts a normal subtitle with opening and credits gaps', () => {
		expect(checkRuntimeFit(srt(3 * MIN, 108 * MIN), 'srt', 120 * 60).ok).toBe(true);
	});

	it('accepts a subtitle that is only offset (sync fixes that)', () => {
		expect(checkRuntimeFit(srt(8 * MIN, 116 * MIN), 'srt', 112 * 60).ok).toBe(true);
	});

	it('rejects a theatrical subtitle on an extended cut', () => {
		// 119-min theatrical dialogue on a 143-min extended file
		const fit = checkRuntimeFit(srt(2 * MIN, 111 * MIN), 'srt', 143 * 60);
		expect(fit.ok).toBe(false);
		expect(fit.reason).toContain('shorter cut');
	});

	it('rejects a subtitle longer than the video', () => {
		const fit = checkRuntimeFit(srt(1 * MIN, 140 * MIN), 'srt', 119 * 60);
		expect(fit.ok).toBe(false);
		expect(fit.reason).toContain('longer cut');
	});

	it('skips the check without a runtime', () => {
		expect(checkRuntimeFit(srt(1 * MIN, 140 * MIN), 'srt', null).ok).toBe(true);
	});
});

describe('mergeStackedSrtCues', () => {
	it('merges a caption split into two simultaneous cues, keeping order', () => {
		const input = [
			'1\n00:00:10,000 --> 00:00:12,000\nI love scotch.',
			'2\n00:00:10,000 --> 00:00:12,000\nScotchy scotch scotch.',
			'3\n00:00:13,000 --> 00:00:14,000\nHere it goes down.'
		].join('\n\n');
		const res = mergeStackedSrtCues(input);
		expect(res.merged).toBe(1);
		expect(res.text).toContain(
			'1\n00:00:10,000 --> 00:00:12,000\nI love scotch.\nScotchy scotch scotch.'
		);
		expect(res.text).toContain('2\n00:00:13,000 --> 00:00:14,000\nHere it goes down.');
	});

	it('leaves back-to-back dialogue alone', () => {
		const input = [
			'1\n00:00:10,000 --> 00:00:12,050\nOne',
			'2\n00:00:12,000 --> 00:00:14,000\nTwo'
		].join('\n\n');
		const res = mergeStackedSrtCues(input);
		expect(res.merged).toBe(0);
		expect(res.text).toBe(input);
	});

	it('leaves unparseable files alone', () => {
		const input = 'garbage\nnot srt';
		expect(mergeStackedSrtCues(input)).toEqual({ text: input, merged: 0 });
	});
});
