// lib/whatsapp/echo.js — step 2b "brain": no AI, just proves the round-trip.
// Step 2c replaces this with the customer agent (same inputs, same outputs).
//
// Input: the turn's kind and its claimed messages. Output: the replies for complete_turn.
//   • agent turn (bot active): one reply echoing what the customer wrote.
//   • server turn (a person has the conversation): no reply — messages are stored for the owner.

export function echoReplies(kind, messages) {
  if (kind !== 'agent') return [];
  const texts = messages
    .filter((m) => ['text', 'button', 'interactive'].includes(m.kind) && typeof m.body === 'string' && m.body.trim())
    .map((m) => m.body.trim().replace(/\s+/g, ' '));
  if (texts.length === 0) {
    return [{ purpose: 'reply', text: "Sawubona! I'm Izulu Concierge (test mode). I can only read text messages for now." }];
  }
  let said = texts.join(' / ');
  if (said.length > 600) said = `${said.slice(0, 600)}…`;
  return [{ purpose: 'reply', text: `Sawubona! I'm Izulu Concierge (test mode). You said: “${said}”` }];
}
