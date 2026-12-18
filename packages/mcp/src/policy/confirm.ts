/**
 * Asking the person at the keyboard before a transaction is signed.
 *
 * The server asks through the MCP client, with an elicitation request: the
 * client shows the question and returns what the person chose. The agent is
 * not in that loop: it neither sees the question nor answers it. A client that
 * cannot ask is answered "cannot", and the transaction is refused (fail
 * closed): a limit that needs a person is not passed because no one could be
 * asked.
 *
 * server.ts installs the asker once the server exists; until then, and in a
 * process with no client, nobody can be asked.
 */

/** How long a person has to answer before the transaction is refused. */
export const CONFIRM_TIMEOUT_MS = 5 * 60_000;

export type Answer =
  | { answer: "yes" }
  /** The person said no, closed the question, or did not answer in time. */
  | { answer: "no"; why: string }
  /** The client has no way to ask a person. */
  | { answer: "cannot" };

export type Asker = (question: string) => Promise<Answer>;

const nobody: Asker = async () => ({ answer: "cannot" });
let asker: Asker = nobody;

/** Use `next` to ask; without an argument, go back to asking nobody. */
export function setAsker(next: Asker = nobody): void {
  asker = next;
}

/** Ask the person. Never throws: a failure to ask is "cannot" or "no". */
export async function askPerson(question: string): Promise<Answer> {
  try {
    return await asker(question);
  } catch {
    return { answer: "no", why: "the question could not be asked" };
  }
}
