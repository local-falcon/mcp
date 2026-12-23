import type { Command, Io } from "./commands.js";
import { CliError, EXIT } from "./errors.js";
import { answerLines, choiceName, fieldsOf, type Answer, type Answers, type Field } from "./inputs.js";
import { pickerFor, type Choice, type Picker } from "./pickers.js";
import { confirm, loading, oneLine, select, text } from "./prompts.js";

/** What the questions need from the screen they are asked on. */
export type Screen = {
  io: Io;
  header: string[];
  /** The items of a list command. */
  read(argv: string[]): Promise<any[]>;
};

/** What a question starts on, where the option has no default. */
const PRESELECTED: Record<string, string> = { grid: "9", radius: "2" };

/** The lines above a question: the header, the command and the other answers, with what there is so far of its own. */
type Above = (own?: Answer) => string[];

function linesAbove(s: Screen, command: Command, answers: Answers, field?: Field): Above {
  return (own) => {
    const shown = field ? { ...answers, [field.name]: own } : answers;
    return [...s.header, `   ${oneLine(command.summary)}`, ...answerLines(command, shown), ""];
  };
}

const PAGE = 100;
const TYPE_IT = Symbol("type it");

/** Asks for one ID, from a list if there is one to pick from. */
async function pickOne(s: Screen, picker: Picker, field: Field, answers: Answers, context: string[], taken: string[]): Promise<Answer | undefined> {
  const argv = picker.argv(answers);
  const toItems = (rows: any[]) =>
    (picker.order ? [...rows].sort(picker.order) : rows).map(picker.choice).filter(({ value }) => value && !taken.includes(value)).map((c) => ({ label: c.label, hint: c.hint, value: c as Choice | typeof TYPE_IT }));
  let rows: any[] = [];
  let notice: string | undefined;
  try {
    rows = await loading(s.io, "Loading", () => s.read([...argv, "--limit", String(PAGE)]), context);
  } catch (error) {
    if (!(error instanceof CliError) || error.exit === EXIT.signIn) throw error;
    notice = error.message;
  }
  let items = toItems(rows);
  let more = rows.length === PAGE && picker.all ? async () => toItems((await s.read([...argv, "--all"])).slice(PAGE)) : undefined;
  if (!items.length && more) {
    try {
      items = await loading(s.io, "Loading", more, context);
      more = undefined;
    } catch (error) {
      if (!(error instanceof CliError) || error.exit === EXIT.signIn) throw error;
      notice = error.message;
    }
  }
  const known = [answers[field.name]?.value].flat();
  for (;;) {
    if (items.length) {
      const picked = await select(s.io, field.label, [...items, { label: picker.other, value: TYPE_IT, pinned: true }], {
        context,
        filter: true,
        notice: rows.length === PAGE && !picker.all ? `The latest ${PAGE}` : undefined,
        initial: (value) => typeof value !== "symbol" && known.includes(value.value),
        more,
      });
      if (picked === undefined) return;
      if (typeof picked !== "symbol") return { value: picked.value, shown: picked.label, suggest: picked.suggest };
    }
    const typed = await text(s.io, picker.other, { context, help: notice ?? (rows.length ? undefined : picker.none), check: needed });
    if (typed !== undefined) return { value: typed, shown: typed };
    if (!items.length) return;
  }
}

const needed = (value: string) => (value ? undefined : "Type an answer first.");

/** Asks for IDs until the person has enough of them. */
async function pickSeveral(s: Screen, picker: Picker, field: Field, answers: Answers, above: Above): Promise<Answer | undefined> {
  const chosen: Answer[] = [];
  const all = (): Answer | undefined =>
    chosen.length ? { ...chosen[0], value: chosen.map((c) => String(c.value)), shown: chosen.map((c) => c.shown).join(", ") } : undefined;
  for (;;) {
    const next = await pickOne(s, picker, field, answers, above(all()), chosen.map((c) => String(c.value)));
    if (next) chosen.push(next);
    else if (!chosen.length) return;
    const again = await confirm(s.io, "Add another?", { context: above(all()) });
    if (again === undefined) chosen.pop();
    else if (!again) return all();
  }
}

const NOT_SET = Symbol("not set");

/** Asks one question. False is going back. An optional answer can be taken away again. */
async function ask(s: Screen, command: Command, field: Field, answers: Answers, optional: boolean): Promise<boolean> {
  const { name, label, option } = field;
  const above = linesAbove(s, command, answers, field);
  const context = above();
  const before = answers[name];
  const unset: { label: string; value: typeof NOT_SET } = { label: "Not set", value: NOT_SET };
  const suggested = Object.values(answers).map((a) => a?.suggest?.[name]).find(Boolean);
  const start = before === undefined ? (suggested ?? PRESELECTED[name] ?? option?.default) : String(before.value);
  // The radius is in the unit chosen, which is miles unless changed.
  const help = name === "radius" ? field.help?.replace("Distance", answers.unit?.value === "km" ? "Kilometers" : "Miles") : field.help;

  const picker = pickerFor(command, name);
  if (picker) {
    if (optional && before) {
      const change = await select<true | typeof NOT_SET>(s.io, label, [{ label: "Pick another", value: true }, unset], { context: above(before) });
      if (change === undefined) return false;
      if (change !== true) {
        answers[name] = undefined;
        return true;
      }
    }
    const answer = field.many ? await pickSeveral(s, picker, field, answers, above) : await pickOne(s, picker, field, answers, context, []);
    if (answer) {
      // What came with an earlier pick does not belong to this one.
      for (const [other, value] of Object.entries(before?.suggest ?? {})) {
        if (answer.value !== before?.value && answers[other]?.value === value) answers[other] = undefined;
      }
      answers[name] = answer;
    }
    return Boolean(answer);
  }
  if (option?.type === "boolean") {
    const yes = await confirm(s.io, `${label}?`, { context, notice: help, initial: before?.value === true });
    if (yes !== undefined) answers[name] = optional && !yes ? undefined : { value: yes, shown: yes ? "Yes" : "No" };
    return yes !== undefined;
  }
  if (option?.choices) {
    const items = option.choices.map((choice) => ({
      label: choiceName(name, choice),
      hint: name === "grid" ? `${Number(choice) ** 2} points` : undefined,
      value: choice as string | typeof NOT_SET,
    }));
    if (optional && option.default === undefined) items.unshift({ ...unset, hint: undefined });
    const picked = await select(s.io, label, items, { context, notice: help, initial: (value) => value === start });
    if (picked === undefined) return false;
    answers[name] = typeof picked === "symbol" ? undefined : { value: picked, shown: choiceName(name, picked) };
    return true;
  }
  const typed = await text(s.io, label, { context, help, initial: before === undefined ? start : String(before.value), check: optional ? undefined : needed });
  if (typed !== undefined) {
    const unit = name === "radius" ? (answers.unit?.value === "km" ? " kilometers" : " miles") : "";
    answers[name] = typed ? { value: typed, shown: typed + unit } : undefined;
  }
  return typed !== undefined;
}

/** Goes through the optional answers for as long as the person likes. */
async function askMore(s: Screen, command: Command, more: Field[], answers: Answers, title = "More options"): Promise<void> {
  let last: Field | undefined;
  for (;;) {
    const items = more.map((f) => ({ label: f.label, hint: answers[f.name]?.shown ?? f.help, value: f as Field | true }));
    const field = await select(s.io, title, [{ label: "Done", value: true }, ...items], {
      context: linesAbove(s, command, answers)(),
      initial: (value) => value === last,
    });
    if (!field || field === true) return;
    last = field;
    await ask(s, command, field, answers, true);
    // The radius is shown with its unit.
    const radius = answers.radius;
    if (radius && field.name === "unit") radius.shown = `${radius.value} ${answers.unit?.value === "km" ? "kilometers" : "miles"}`;
  }
}

/**
 * Asks for what a command needs, one question at a time, and says whether to run it. Esc goes back
 * a question. `resume` starts at the end, for answers that turned out not to work.
 */
export async function askAll(s: Screen, command: Command, answers: Answers, resume: boolean): Promise<boolean> {
  const { asked, more, oneOf } = fieldsOf(command);
  const steps = asked.map((field) => () => ask(s, command, field, answers, false));
  if (more.length) {
    steps.push(async () => {
      for (;;) {
        if (oneOf && !more.some((f) => answers[f.name])) {
          await askMore(s, command, more, answers, "What do you want to change?");
          if (!more.some((f) => answers[f.name])) return false;
        }
        const hint = command.credits ? "shows the cost first, and asks before using credits" : undefined;
        const go = await select(s.io, "Ready", [
          { label: "Go ahead", hint, value: true },
          { label: "More options", hint: more.map((f) => f.label.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())).join(", "), value: false },
        ], { context: linesAbove(s, command, answers)() });
        if (go === undefined) return false;
        if (go) return true;
        await askMore(s, command, more, answers);
      }
    });
  }
  let at = resume ? Math.max(0, steps.length - 1) : 0;
  while (at < steps.length) {
    if (at < 0) return false;
    at += (await steps[at]()) ? 1 : -1;
  }
  return true;
}
