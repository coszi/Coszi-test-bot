"use strict";

const MEMBER_ID_RE = /^\d{6,32}$/;
const THREAD_ID_RE = /^\d{6,32}$/;
const MAX_MESSAGE_LENGTH = 2000;
const RECIPIENT_COOLDOWN_MS = 60_000;
const GLOBAL_WINDOW_MS = 60 * 60_000;
const GLOBAL_MAX_SENDS = 10;

function createPmCenter({
  getApi,
  isKnownGroup,
  resolveMembers,
  send,
  now = Date.now
} = {}) {
  if (
    typeof getApi !== "function" ||
    typeof isKnownGroup !== "function" ||
    typeof resolveMembers !== "function" ||
    typeof send !== "function"
  ) {
    throw new TypeError("PM Center handlers are incomplete.");
  }

  const recipientLastSent = new Map();
  const recentSends = [];

  function fail(message, status = 400, diagnostic = null) {
    const error = new Error(message);
    error.status = status;
    error.diagnostic = diagnostic;
    throw error;
  }

  function prune() {
    const cutoff = now() - GLOBAL_WINDOW_MS;

    while (recentSends.length && recentSends[0] <= cutoff) {
      recentSends.shift();
    }

    for (const [userId, sentAt] of recipientLastSent) {
      if (now() - sentAt > GLOBAL_WINDOW_MS) {
        recipientLastSent.delete(userId);
      }
    }
  }

  async function validateGroup(threadId) {
    if (!THREAD_ID_RE.test(threadId)) {
      fail("Invalid Messenger group ID.");
    }

    if (!(await isKnownGroup(threadId))) {
      fail("The selected group is invalid or unavailable. Reload the group list.");
    }
  }

  async function getMembers(threadId) {
    threadId = String(threadId || "").trim();

    await validateGroup(threadId);

    const api = getApi();

    if (!api) {
      fail("Messenger is not connected.", 409);
    }

    const result = await resolveMembers(api, threadId);
    const rawMembers = Array.isArray(result?.members)
      ? result.members
      : [];

    const members = rawMembers
      .map(member => ({
        user_id: String(member?.user_id || ""),
        name: String(member?.name || "").slice(0, 100),
        resolved: member?.resolved === true
      }))
      .filter(member => MEMBER_ID_RE.test(member.user_id));

    if (!members.length) {
      fail("No usable group members were returned. Check Messenger group access.", 503);
    }

    const unresolved = members.filter(member => !member.resolved).length;

    return {
      ok: true,
      thread_id: threadId,
      members,
      diagnostics: {
        stage: "complete",
        total: members.length,
        named: members.length - unresolved,
        unresolved,
        fallbackLabelsUsed: unresolved > 0
      }
    };
  }

  async function sendToMember({
    thread_id,
    user_id,
    message,
    confirmed
  } = {}) {
    const threadId = String(thread_id || "").trim();
    const userId = String(user_id || "").trim();
    const text = String(message || "").trim();

    if (confirmed !== true) {
      fail("Confirm the selected recipient and message before sending.");
    }

    await validateGroup(threadId);

    if (!MEMBER_ID_RE.test(userId)) {
      fail("Choose one valid member from the selected group.");
    }

    if (!text || text.length > MAX_MESSAGE_LENGTH) {
      fail("Message must be between 1 and 2000 characters.");
    }

    const api = getApi();

    if (!api) {
      fail("Messenger is not connected.", 409);
    }

    // Verify that the selected recipient is still in the chosen group.
    const result = await resolveMembers(api, threadId);
    const members = Array.isArray(result?.members)
      ? result.members
      : [];

    const isMember = members.some(
      member => String(member?.user_id || "") === userId
    );

    if (!isMember) {
      fail("That recipient is no longer in the selected group. Reload the member list.");
    }

    prune();

    const lastSent = recipientLastSent.get(userId) || 0;

    if (now() - lastSent < RECIPIENT_COOLDOWN_MS) {
      fail("Please wait before sending another PM to this member.", 429);
    }

    if (recentSends.length >= GLOBAL_MAX_SENDS) {
      fail("PM sending is temporarily rate-limited. Try again later.", 429);
    }

    const reservedAt = now();

    recipientLastSent.set(userId, reservedAt);
    recentSends.push(reservedAt);

    try {
      const info = await send(api, text, userId);

      return {
        ok: true,
        recipient_id: userId,
        message_id: String(info?.messageID || info?.messageId || ""),
        sent_at: new Date(reservedAt).toISOString(),
        diagnostics: {
          stage: "complete",
          membershipVerified: true,
          deliveryCallCompleted: true
        }
      };
    } catch (error) {
      recipientLastSent.delete(userId);

      const index = recentSends.lastIndexOf(reservedAt);
      if (index >= 0) recentSends.splice(index, 1);

      error.status = Number(error.status) || 502;
      error.diagnostic = {
        stage: "messenger-send",
        code: "MESSENGER_SEND_FAILED",
        detail: String(error.message || error).slice(0, 180)
      };

      throw error;
    }
  }

  return {
    getMembers,
    sendToMember
  };
}

module.exports = { createPmCenter };
