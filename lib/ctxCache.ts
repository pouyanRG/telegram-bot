import type { Context } from "grammy";

export type CachedUserState = { isBanned: boolean; isPro: boolean };

type CtxCacheEntry = {
  isAdmin?: boolean;
  mode?: string | undefined;
  modeLoaded?: boolean;
  userState?: CachedUserState | null;
  userStateLoaded?: boolean;
};

const ctxMap = new WeakMap<Context, CtxCacheEntry>();

function entry(ctx: Context): CtxCacheEntry {
  let e = ctxMap.get(ctx);
  if (!e) {
    e = {};
    ctxMap.set(ctx, e);
  }
  return e;
}

export function getCtxIsAdmin(ctx: Context): boolean | undefined {
  return ctxMap.get(ctx)?.isAdmin;
}

export function setCtxIsAdmin(ctx: Context, value: boolean) {
  entry(ctx).isAdmin = value;
}

export function getCtxMode(ctx: Context): { loaded: boolean; mode: string | undefined } {
  const e = ctxMap.get(ctx);
  return { loaded: !!e?.modeLoaded, mode: e?.mode };
}

export function setCtxMode(ctx: Context, mode: string | undefined) {
  const e = entry(ctx);
  e.mode = mode;
  e.modeLoaded = true;
}

export function getCtxUserState(
  ctx: Context
): { loaded: boolean; userState: CachedUserState | null } {
  const e = ctxMap.get(ctx);
  return { loaded: !!e?.userStateLoaded, userState: e?.userState ?? null };
}

export function setCtxUserState(ctx: Context, userState: CachedUserState | null) {
  const e = entry(ctx);
  e.userState = userState;
  e.userStateLoaded = true;
}
