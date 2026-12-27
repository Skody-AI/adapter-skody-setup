/** Validate Ubuntu's five-field syntax without installing cron or writing a user crontab. */
export function validateSchedule(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value.replaceAll("\t", ""))) throw new Error("Cron schedule must be one line.");
  const fields = value.trim().split(/[ \t]+/);
  if (
    fields.length === 1 &&
    ["@reboot", "@yearly", "@annually", "@monthly", "@weekly", "@daily", "@midnight", "@hourly"].includes(fields[0])
  ) {
    return fields[0];
  }
  if (fields.length !== 5) throw new Error("Invalid cron schedule: use five time fields or a supported @nickname.");
  const limits = [
    { name: "minute", min: 0, max: 59, names: [] },
    { name: "hour", min: 0, max: 23, names: [] },
    { name: "day of month", min: 1, max: 31, names: [] },
    {
      name: "month",
      min: 1,
      max: 12,
      names: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"],
    },
    { name: "day of week", min: 0, max: 7, names: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] },
  ];
  for (const [index, field] of fields.entries()) {
    const { name, min, max, names } = limits[index];
    const invalid = () => new Error(`Invalid cron schedule: check the ${name} field (${min}-${max}).`);
    const number = (text: string): number => {
      const named = names.indexOf(text.toLowerCase());
      const value = /^\d+$/.test(text) ? Number(text) : named < 0 ? NaN : named + min;
      if (!Number.isInteger(value) || value < min || value > max) throw invalid();
      return value;
    };
    for (const part of field.split(",")) {
      // Steps apply to a range or *, not a single value. Keep cron's day-field semantics intact.
      const match = /^(\*|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?)(?:\/(\d+))?$/.exec(part);
      if (!match) throw invalid();
      const [, span, step] = match;
      if (
        step !== undefined &&
        (Number(step) < 1 || Number(step) > 2_147_483_647 || (span !== "*" && !span.includes("-")))
      )
        throw invalid();
      if (span === "*") continue;
      const [from, to] = span.split("-");
      const first = number(from);
      if (to !== undefined && first > number(to)) throw invalid();
    }
  }
  return fields.join(" ");
}
