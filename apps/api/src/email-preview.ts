export type LocalAuthEmail = {
  to: string;
  subject: string;
  text: string;
};

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/gu, " ").trim();
}

/** Format a local-only auth email without sending or persisting it. */
export function formatLocalAuthEmail(input: LocalAuthEmail): string {
  return [
    "",
    "========== ORBIT LOCAL EMAIL (NOT SENT) ==========",
    \`To: \${singleLine(input.to)}\`,
    \`Subject: \${singleLine(input.subject)}\`,
    "",
    input.text.trim(),
    "========== END ORBIT LOCAL EMAIL =================",
    "",
  ].join("\n");
}
