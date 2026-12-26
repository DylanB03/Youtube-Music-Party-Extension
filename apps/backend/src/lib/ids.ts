const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const V2_ROOM_ID_PATTERN = /^rm_([A-Z0-9]{4,16})_([0-9a-f]{16})(?:_([0-9a-f]{16}))?$/;
const LEGACY_ROOM_ID_PATTERN = /^room_[0-9a-f]{24}$/;
const INVITE_CODE_PATTERN = /^[A-Z0-9]{4,16}$/;

export function generateId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const token = toHex(bytes);
  return `${prefix}_${token}`;
}

export function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return toHex(bytes);
}

export function generateInviteCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  let code = "";
  for (const byte of bytes) {
    code += INVITE_ALPHABET[byte % INVITE_ALPHABET.length];
  }
  return code;
}

export function isValidInviteCode(code: string): boolean {
  return INVITE_CODE_PATTERN.test(code);
}

export async function generateRoomId(
  inviteCode: string,
  secret?: string,
): Promise<string> {
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(8)));
  const base = `rm_${inviteCode}_${nonce}`;
  if (!secret) return base;
  const sig = await hmacHex(secret, base);
  return `${base}_${sig}`;
}

export type ParsedRoomId =
  | { kind: "v2"; inviteCode: string; base: string; signature?: string }
  | { kind: "legacy" };

export function parseRoomId(roomId: string): ParsedRoomId | null {
  const v2 = roomId.match(V2_ROOM_ID_PATTERN);
  if (v2?.[1] && v2[2]) {
    return {
      kind: "v2",
      inviteCode: v2[1],
      base: `rm_${v2[1]}_${v2[2]}`,
      signature: v2[3],
    };
  }
  if (LEGACY_ROOM_ID_PATTERN.test(roomId)) {
    return { kind: "legacy" };
  }
  return null;
}

export async function verifyRoomIdSignature(
  parsed: ParsedRoomId,
  secret?: string,
): Promise<boolean> {
  if (!secret || parsed.kind !== "v2") return true;
  if (!parsed.signature) return false;
  const expected = await hmacHex(secret, parsed.base);
  return timingSafeEqual(parsed.signature, expected);
}

export function inviteDurableObjectName(inviteCode: string): string {
  return `invite:${inviteCode}`;
}

export function timingSafeEqual(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const maxLength = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLength; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return toHex(new Uint8Array(signature).slice(0, 8));
}
