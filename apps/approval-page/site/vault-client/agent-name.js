// The agent's name in a setup or approval link: a label the agent chose. It
// is never signed and never trusted; the pages show it as text, next to the
// agent's key.

const ALLOWED = /^[\p{L}\p{M}\p{N} .\-_']+$/u;

/** The trimmed name, or throws an Error whose message starts "The agent name". */
export function checkAgentName(text) {
  if (typeof text !== 'string') throw new Error('The agent name must be text');
  const name = text.trim();
  if (name.length < 1 || [...name].length > 24) throw new Error('The agent name must be 1 to 24 characters');
  if (!ALLOWED.test(name)) throw new Error("The agent name may only have letters, digits, spaces and . - _ '");
  if (name.includes('  ')) throw new Error('The agent name must not have two spaces in a row');
  return name;
}
