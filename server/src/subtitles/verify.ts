/** Check that a downloaded subtitle is real, in the right language, and fits the video. */
import { franc, francAll } from 'franc';
import iconv from 'iconv-lite';

export interface Cue { start: number; end: number; text: string }

const LEGACY: Record<string, string> = {
  ar: 'windows-1256', fa: 'windows-1256', ur: 'windows-1256', he: 'windows-1255', ru: 'windows-1251', uk: 'windows-1251',
  bg: 'windows-1251', sr: 'windows-1251', el: 'windows-1253', tr: 'windows-1254', pl: 'windows-1250', cs: 'windows-1250',
  hu: 'windows-1250', ro: 'windows-1250', th: 'windows-874', vi: 'windows-1258', zh: 'gb18030', ja: 'shift_jis', ko: 'euc-kr',
};

/** Bytes to text. Old subtitle files are often in a regional encoding rather than UTF-8. */
export function decodeSubtitle(buf: Buffer, lang: string): string {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf[0] === 0xff && buf[1] === 0xfe) return iconv.decode(buf.subarray(2), 'utf-16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) return iconv.decode(buf.subarray(2), 'utf-16be');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return iconv.decode(buf, LEGACY[lang] ?? 'windows-1252');
  }
}

const toSec = (h: string, m: string, s: string, ms: string) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, '0').slice(0, 3)) / 1000;
const TIME = /(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})/;
const ASS = /^Dialogue:\s*[^,]*,(\d+):(\d{2}):(\d{2})\.(\d{2}),(\d+):(\d{2}):(\d{2})\.(\d{2}),(?:[^,]*,){6}(.*)$/;

export function parseCues(text: string): Cue[] {
  const cues: Cue[] = [];
  const lines = text.replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let m = TIME.exec(line);
    if (m) {
      const body: string[] = [];
      while (i + 1 < lines.length && lines[i + 1]!.trim() !== '') body.push(lines[++i]!);
      cues.push({ start: toSec(m[1]!, m[2]!, m[3]!, m[4]!), end: toSec(m[5]!, m[6]!, m[7]!, m[8]!), text: body.join(' ').replace(/<[^>]+>|\{[^}]*\}/g, '').trim() });
    } else if ((m = ASS.exec(line))) {
      cues.push({ start: toSec(m[1]!, m[2]!, m[3]!, m[4]! + '0'), end: toSec(m[5]!, m[6]!, m[7]!, m[8]! + '0'), text: m[9]!.replace(/\{[^}]*\}|\\[Nnh]/g, ' ').trim() });
    }
  }
  return cues;
}

const SCRIPTS: Record<string, RegExp> = {
  arabic: /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/g,
  hebrew: /[֐-׿]/g,
  cyrillic: /[Ѐ-ӿ]/g,
  greek: /[Ͱ-Ͽ]/g,
  thai: /[฀-๿]/g,
  devanagari: /[ऀ-ॿ]/g,
  bengali: /[ঀ-৿]/g,
  han: /[一-鿿]/g,
  kana: /[぀-ヿ]/g,
  hangul: /[가-힯]/g,
  latin: /[a-zÀ-ɏ]/gi,
};
const LANG_SCRIPT: Record<string, string> = {
  ar: 'arabic', fa: 'arabic', ur: 'arabic', he: 'hebrew', ru: 'cyrillic', uk: 'cyrillic', bg: 'cyrillic', sr: 'cyrillic',
  el: 'greek', th: 'thai', hi: 'devanagari', bn: 'bengali', zh: 'han', ja: 'kana', ko: 'hangul',
};
const ISO3: Record<string, string[]> = {
  en: ['eng', 'sco'], fr: ['fra'], es: ['spa', 'glg', 'cat'], de: ['deu'], it: ['ita'], pt: ['por', 'glg'], nl: ['nld', 'afr'], sv: ['swe'],
  da: ['dan', 'nob', 'nno'], no: ['nob', 'nno', 'dan'], fi: ['fin'], pl: ['pol'], cs: ['ces', 'slk'], hu: ['hun'], ro: ['ron'],
  tr: ['tur', 'azj'], id: ['ind', 'zlm'], vi: ['vie'], hr: ['hrv', 'bos', 'srp'], sk: ['slk', 'ces'], sl: ['slv'], ms: ['zlm', 'ind'],
  uk: ['ukr'], ru: ['rus'], bg: ['bul'], sr: ['srp'], fa: ['pes', 'fas'], ur: ['urd'], ar: ['arb', 'ara'],
};

/** Is this text written in the requested language? Returns a plain-language problem or null. */
export function checkLanguage(text: string, lang: string): string | null {
  const sample = text.slice(0, 20000);
  const count = (name: string) => (sample.match(SCRIPTS[name]!) ?? []).length;
  const want = LANG_SCRIPT[lang] ?? 'latin';
  const totals = Object.fromEntries(Object.keys(SCRIPTS).map((k) => [k, count(k)])) as Record<string, number>;
  const letters = Object.values(totals).reduce((a, b) => a + b, 0);
  if (letters < 200) return 'it has almost no text';
  let share = totals[want]! / letters;
  if (lang === 'ja') share = (totals.kana! + totals.han!) / letters;
  if (lang === 'zh' && totals.kana! / letters > 0.1) return 'it is Japanese, not Chinese';
  if (share < 0.5) {
    const actual = Object.entries(totals).sort((a, b) => b[1] - a[1])[0]![0];
    return `it is written in ${actual} script, not the requested language`;
  }
  const expected = ISO3[lang];
  if (!expected || ['han', 'kana', 'hangul', 'thai', 'hebrew', 'greek', 'devanagari', 'bengali'].includes(want)) return null;
  const top = francAll(sample, { minLength: 50 }).slice(0, 3).map(([code]) => code);
  if (top[0] === 'und' || top.some((c) => expected.includes(c))) return null;
  return `it looks like another language (${franc(sample)})`;
}

const AD = /(opensubtitles|subscene|yify|yts\.|addic7ed|www\.|\.com|\.org|advertis|support us|become vip|subtitles by|sync(ed)? (and|&) corrected|downloaded from)/i;

export interface SubtitleCheck { ok: boolean; reason: string; text: string; cues: number }

/** Full check of a subtitle file against the video it is for. `duration` is the video length in seconds, if known. */
export function verifySubtitle(buf: Buffer, lang: string, duration: number | null): SubtitleCheck {
  const text = decodeSubtitle(buf, lang);
  const bad = (reason: string): SubtitleCheck => ({ ok: false, reason, text, cues: 0 });
  if (/^\s*(<!doctype|<html)/i.test(text)) return bad('the site sent a web page instead of a subtitle');
  const cues = parseCues(text);
  const real = cues.filter((c) => c.text && !AD.test(c.text));
  const minCues = duration ? Math.max(15, Math.floor(duration / 60)) : 15; // at least one line a minute
  if (real.length < minCues) return bad(real.length ? `it has only ${real.length} lines` : 'it is empty or not a subtitle file');
  const langProblem = checkLanguage(real.map((c) => c.text).join('\n'), lang);
  if (langProblem) return bad(langProblem);
  if (duration && duration > 120) {
    const last = Math.max(...real.map((c) => c.end));
    if (last > duration + 180) return bad(`its timing runs to ${Math.round(last / 60)} min but the video is ${Math.round(duration / 60)} min`);
    // A subtitle for one cartoon of a double episode stops half way; one for the whole file runs to the end.
    if (last < duration * 0.6) return bad(`it stops at ${Math.round(last / 60)} min of a ${Math.round(duration / 60)} min video, so it is for a shorter cut or only part of this file`);
    const first = Math.min(...real.map((c) => c.start));
    if (first > Math.max(600, duration * 0.4)) return bad(`its first line is at ${Math.round(first / 60)} min, so it is timed for a longer video than this one`);
  }
  return { ok: true, reason: '', text, cues: real.length };
}
