import { Effect, FileSystem, Predicate } from "effect";
import { TomlDate, parse as parseToml } from "smol-toml";
import { type Finding, findingTarget, makeFinding, pyRepr } from "./checks.mts";
import { InputError, formatBoundaryError } from "./errors.mts";
import { isRecord } from "./model.mts";
import { RULES } from "./rules.mts";

export const MAX_DAYS = 180;

export interface Waiver {
  readonly rule: string;
  readonly target: string;
  readonly reason: string;
  readonly owner: string;
  readonly expires: string; // YYYY-MM-DD
  used: number;
}

const matchCharClass = (
  pat: ReadonlyArray<string>,
  start: number,
  ch: string,
): { readonly matched: boolean; readonly next: number } | null => {
  let j = start + 1;
  const negate = pat[j] === "!";
  if (negate) j++;
  if (pat[j] === "]") j++;
  while (j < pat.length && pat[j] !== "]") j++;
  if (j >= pat.length) return null;
  const contentStart = negate ? start + 2 : start + 1;
  let hit = false;
  for (let k = contentStart; k < j;) {
    const lo = pat[k];
    const dash = pat[k + 1];
    const hi = pat[k + 2];
    if (lo !== undefined && dash === "-" && hi !== undefined && k + 2 < j) {
      if (lo <= hi && ch >= lo && ch <= hi) hit = true;
      k += 3;
    } else {
      if (lo === ch) hit = true;
      k += 1;
    }
  }
  return { matched: negate ? !hit : hit, next: j + 1 };
};

export const fnmatchCase = (value: string, pattern: string): boolean => {
  const val = Array.from(value);
  const pat = Array.from(pattern);
  let vi = 0;
  let pi = 0;
  let starPat = -1;
  let starVal = 0;
  while (vi < val.length) {
    const p = pat[pi];
    const v = val[vi] ?? "";
    if (p === "*") {
      starPat = pi++;
      starVal = vi;
    } else if (p === "?") {
      pi++;
      vi++;
    } else if (p === "[") {
      const cls = matchCharClass(pat, pi, v);
      if (cls === null) {
        if (v === "[") {
          pi++;
          vi++;
        } else if (starPat !== -1) {
          pi = starPat + 1;
          vi = ++starVal;
        } else {
          return false;
        }
      } else if (cls.matched) {
        pi = cls.next;
        vi++;
      } else if (starPat !== -1) {
        pi = starPat + 1;
        vi = ++starVal;
      } else {
        return false;
      }
    } else if (p === v) {
      pi++;
      vi++;
    } else if (starPat !== -1) {
      pi = starPat + 1;
      vi = ++starVal;
    } else {
      return false;
    }
  }
  while (pat[pi] === "*") pi++;
  return pi === pat.length;
};

export const parseIsoDate = (value: string): Effect.Effect<string, InputError> => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return Effect.fail(new InputError({ message: `invalid ISO date: ${pyRepr(value)}` }));
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) {
    return Effect.fail(new InputError({ message: `invalid ISO date: ${pyRepr(value)}` }));
  }
  return Effect.succeed(value);
};

const dateToDays = (iso: string): number => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return 0;
  return Math.floor(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86_400_000);
};

const extractTomlDate = (value: unknown): string | null => {
  if (!(value instanceof TomlDate)) return null;
  if (!value.isDate() && !value.isDateTime()) return null;
  if (!value.isValid()) return null;
  return value.toISOString().slice(0, 10);
};

const waiverMatches = (w: Waiver, f: Finding): boolean => {
  if (!fnmatchCase(f.rule, w.rule)) return false;
  const candidates = new Set<string>([findingTarget(f)]);
  if (f.group) candidates.add(f.group);
  if (f.tool) candidates.add(f.tool);
  for (const c of candidates) {
    if (fnmatchCase(c, w.target)) return true;
  }
  return false;
};

export const parseTomlDocument = (path: string, text: string): Effect.Effect<Record<string, unknown>, InputError> =>
  Effect.try({
    try: () => parseToml(text),
    catch: (failure) => new InputError({ message: `${path}: ${formatBoundaryError(failure)}` }),
  });

export const loadWaivers = (
  path: string,
  today: string,
): Effect.Effect<Array<Waiver>, InputError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs
      .readFileString(path, "utf8")
      .pipe(Effect.mapError((failure) => new InputError({ message: `${path}: ${formatBoundaryError(failure)}` })));
    const doc = yield* parseTomlDocument(path, text);
    const entries = doc.waiver === undefined ? [] : doc.waiver;
    if (!Array.isArray(entries)) {
      return yield* new InputError({ message: `${path}: use [[waiver]] tables` });
    }
    const ruleIds = Object.keys(RULES);
    const todayDays = dateToDays(today);
    const out: Array<Waiver> = [];
    for (let i = 0; i < entries.length; i++) {
      const w = entries[i];
      const where = `${path} waiver #${i + 1}`;
      if (!isRecord(w)) {
        return yield* new InputError({ message: `${where}: use [[waiver]] tables` });
      }
      for (const key of ["rule", "target", "reason", "owner", "expires"] as const) {
        const val = w[key];
        if (val === undefined || (Predicate.isString(val) && !val.trim())) {
          return yield* new InputError({ message: `${where}: missing ${pyRepr(key)} (CONF-2)` });
        }
        if (key !== "expires" && !Predicate.isString(val)) {
          return yield* new InputError({ message: `${where}: ${key} must be a string` });
        }
      }
      const expires = extractTomlDate(w.expires);
      if (expires === null) {
        return yield* new InputError({
          message: `${where}: expires must be a TOML date like 2027-01-31`,
        });
      }
      const rule = String(w.rule);
      const target = String(w.target);
      const reason = String(w.reason).trim();
      const owner = String(w.owner).trim();
      if (!ruleIds.some((r) => fnmatchCase(r, rule))) {
        return yield* new InputError({
          message: `${where}: rule ${pyRepr(rule)} matches no rule ID`,
        });
      }
      if (dateToDays(expires) - todayDays > MAX_DAYS) {
        return yield* new InputError({
          message: `${where}: expires more than ${MAX_DAYS} days from today (CONF-2)`,
        });
      }
      out.push({ rule, target, reason, owner, expires, used: 0 });
    }
    return out;
  });

export const applyWaivers = (
  findings: ReadonlyArray<Finding>,
  waivers: ReadonlyArray<Waiver>,
  today: string,
  skipped: ReadonlySet<string> = new Set(),
): Array<Finding> => {
  const active = waivers.filter((w) => w.expires >= today);
  const result = findings.map((f) => ({ ...f }));
  for (const f of result) {
    for (const w of active) {
      if (waiverMatches(w, f)) {
        f.waived = true;
        f.waiverReason = `${w.reason} (owner ${w.owner}, expires ${w.expires})`;
        w.used += 1;
        break;
      }
    }
  }
  const ruleIds = Object.keys(RULES);
  const extra: Array<Finding> = [];
  for (const w of waivers) {
    if (w.expires < today) {
      extra.push(
        makeFinding(
          "CONF-3",
          `waiver for ${w.rule} on ${pyRepr(w.target)} expired ${w.expires}; findings are active again`,
          {
            group: w.target,
          },
        ),
      );
    } else if (w.used === 0 && !ruleIds.filter((r) => fnmatchCase(r, w.rule)).every((r) => skipped.has(r))) {
      extra.push(
        makeFinding("CONF-3", `waiver for ${w.rule} on ${pyRepr(w.target)} matched nothing`, {
          group: w.target,
        }),
      );
    }
  }
  return [...result, ...extra];
};
