export interface ScheduleDraft {
  name: string;
  text: string;
  agent: 'claude' | 'codex' | 'gemini' | null;
  days: number[]; // 0=Sun..6=Sat
  time: string; // HH:MM
}

const DAY_PATTERNS: [RegExp, number][] = [
  [/อาทิตย์|\bsun(?:day)?\b/i, 0],
  [/จันทร์|\bmon(?:day)?\b/i, 1],
  [/อังคาร|\btue(?:sday)?\b/i, 2],
  [/พุธ|\bwed(?:nesday)?\b/i, 3],
  [/พฤหัส|\bthu(?:rsday)?\b/i, 4],
  [/ศุกร์|\bfri(?:day)?\b/i, 5],
  [/เสาร์|\bsat(?:urday)?\b/i, 6],
];

/** Parses a Thai or English natural-language schedule request into editable form fields. */
export function parseScheduleDraft(raw: string): ScheduleDraft {
  const input = raw.trim();
  const days = new Set<number>();

  if (/วันธรรมดา|จันทร์\s*[-–ถึง]\s*ศุกร์|\bweekdays?\b/i.test(input)) {
    [1, 2, 3, 4, 5].forEach((d) => days.add(d));
  } else if (/เสาร์\s*[-–ถึง]\s*อาทิตย์|สุดสัปดาห์|\bweekends?\b/i.test(input)) {
    [0, 6].forEach((d) => days.add(d));
  } else {
    for (const [re, day] of DAY_PATTERNS) if (re.test(input)) days.add(day);
    if (!days.size && /ทุกวัน|everyday|\bevery\s+day\b|\bdaily\b/i.test(input)) {
      [0, 1, 2, 3, 4, 5, 6].forEach((d) => days.add(d));
    }
  }
  if (!days.size) days.add(1); // Default Monday if unspecified.

  let hour = 9;
  let minute = 0;
  const hhmm = /\b([01]?\d|2[0-3]):([0-5]\d)\b/.exec(input);
  const ampm = /\b(1[0-2]|0?\d)\s*(am|pm)\b/i.exec(input);
  const thMorning = /(\d{1,2})\s*โมง(?:\s*ครึ่ง)?(?:\s*(\d{1,2})\s*นาที)?/.exec(input);
  const thAfternoon = /บ่าย\s*(\d{1,2})(?:\s*โมง)?/.exec(input);
  const thEvening = /(\d{1,2})?\s*ทุ่ม/.exec(input);
  if (hhmm) {
    hour = Number(hhmm[1]);
    minute = Number(hhmm[2]);
  } else if (ampm) {
    hour = Number(ampm[1]) % 12 + (ampm[2]!.toLowerCase() === 'pm' ? 12 : 0);
  } else if (thAfternoon) {
    hour = (Number(thAfternoon[1]) % 12) + 12;
  } else if (thEvening) {
    hour = 18 + (thEvening[1] ? Number(thEvening[1]) : 1);
  } else if (thMorning) {
    hour = Number(thMorning[1]);
    minute = thMorning[2] ? Number(thMorning[2]) : /ครึ่ง/.test(thMorning[0]) ? 30 : 0;
  } else if (/เที่ยง/.test(input)) {
    hour = 12;
  }
  hour = Math.max(0, Math.min(23, hour));
  minute = Math.max(0, Math.min(59, minute));
  const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

  let agent: ScheduleDraft['agent'] = null;
  if (/\bclaude\b/i.test(input)) agent = 'claude';
  else if (/\bcodex\b|\bgpt\b/i.test(input)) agent = 'codex';
  else if (/\bgemini\b/i.test(input)) agent = 'gemini';

  const name = input.length > 60 ? `${input.slice(0, 57)}…` : input;
  return { name: name || 'Scheduled task', text: input, agent, days: [...days].sort((a, b) => a - b), time };
}
