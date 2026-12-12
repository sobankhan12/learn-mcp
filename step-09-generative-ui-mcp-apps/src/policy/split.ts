// Splits a policy document into passages: one passage per numbered rule
// (book lesson 19.13). Used by `npm run embed` (on your machine) and, from
// prompt 6, by add_policy_document (in the Worker). It imports nothing, so
// Node can run it as it is.
//
// The format is plain Markdown:
//
//   # Discount policy                                 <- line 1: the title
//   Owner: Sales manager. Applies to every sales rep.  <- line 2: not a rule
//                                                      <- line 3
//   1. A sales rep may give up to 10% off ...           <- line 4: a passage
//      ... a rule may continue on indented lines.       <- joins line 4's passage
//   2. A discount above 10% needs ...                   <- line 6: a passage
//
// A passage's line is the line its number is on, counting the title and blank
// lines, so "Discount policy, line 4" points at exactly what a person sees
// when they open the file.

export interface Passage {
  /** The line of the source document the rule starts on (1 = first line). */
  line: number;
  /** The rule's text, without its number. */
  content: string;
}

export interface SplitDocument {
  title: string;
  passages: Passage[];
}

/** Limits, so one document can't fill the table or one passage a prompt. */
export const MAX_DOCUMENT_CHARACTERS = 20_000;
export const MAX_RULES = 50;
export const MAX_RULE_CHARACTERS = 1_000;

/** Thrown with a message a person (or the model, via a tool error) can act on. */
export class PolicyFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyFormatError";
  }
}

const RULE = /^(\d{1,3})\.\s+(.+)$/;
const CONTINUATION = /^\s+(\S.*)$/;

export function splitPolicy(text: string): SplitDocument {
  if (text.length > MAX_DOCUMENT_CHARACTERS) {
    throw new PolicyFormatError(`The document has ${text.length} characters; the most allowed is ${MAX_DOCUMENT_CHARACTERS}. Split it into smaller documents.`);
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const title = /^#\s+(.+)$/.exec(lines[0]?.trim() ?? "")?.[1]?.trim();
  if (!title) {
    throw new PolicyFormatError("The first line must be the title, written as '# Title'.");
  }

  const passages: Passage[] = [];
  let current: Passage | null = null;
  for (const [index, raw] of lines.entries()) {
    // A rule starts at the left margin; an indented line continues the rule above.
    const rule = /^\S/.test(raw) ? RULE.exec(raw.trimEnd()) : null;
    const continuation = CONTINUATION.exec(raw);
    if (rule) {
      current = { line: index + 1, content: (rule[2] ?? "").trim() };
      passages.push(current);
    } else if (current && continuation) {
      current.content += ` ${(continuation[1] ?? "").trim()}`;
    } else {
      // A blank line, the title, or any other line (such as "Owner: ...")
      // ends the rule before it and isn't a passage itself.
      current = null;
    }
  }

  if (passages.length === 0) {
    throw new PolicyFormatError("The document has no numbered rules. Write each rule on its own line, starting '1. ', '2. ' and so on.");
  }
  if (passages.length > MAX_RULES) {
    throw new PolicyFormatError(`The document has ${passages.length} rules; the most allowed is ${MAX_RULES}. Split it into smaller documents.`);
  }
  for (const passage of passages) {
    if (passage.content.length > MAX_RULE_CHARACTERS) {
      throw new PolicyFormatError(`The rule on line ${passage.line} has ${passage.content.length} characters; the most allowed is ${MAX_RULE_CHARACTERS}.`);
    }
  }
  return { title, passages };
}
