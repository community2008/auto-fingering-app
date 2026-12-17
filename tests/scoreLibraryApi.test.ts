import { describe, expect, it, vi } from "vitest";
import { handleApi } from "../worker/index";
import type { LibraryEnv, R2BucketLike, R2ListOptionsLike, R2PutOptionsLike } from "../worker/types";
import type { LibraryListResponse, LibraryScore } from "../shared/scoreLibrary";

const MUSICXML = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <work-title>天空之城</work-title>
  <identification><creator type="composer">久石让</creator></identification>
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
</score-partwise>`;

const ETUDE = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="4.0">
  <work-title>C 大调练习曲</work-title>
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
</score-partwise>`;

interface FakeEntry {
  bytes: Uint8Array;
  uploaded: Date;
  etag: string;
  httpMetadata?: R2PutOptionsLike["httpMetadata"];
  customMetadata?: Record<string, string>;
}

class FakeR2 implements R2BucketLike {
  objects = new Map<string, FakeEntry>();
  putCalls = 0;

  private toObject(key: string, entry: FakeEntry, include?: string[]) {
    const bytes = entry.bytes;
    const object = {
      key,
      size: bytes.byteLength,
      uploaded: entry.uploaded,
      etag: entry.etag,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      text: async () => new TextDecoder().decode(bytes),
      ...(include && !include.includes("customMetadata") ? {} : { customMetadata: entry.customMetadata ?? {} }),
      ...(include && !include.includes("httpMetadata") ? {} : { httpMetadata: entry.httpMetadata ?? {} }),
    };
    return object;
  }

  async get(key: string) {
    const entry = this.objects.get(key);
    return entry ? this.toObject(key, entry) : null;
  }

  async put(key: string, value: ArrayBuffer | Uint8Array | string, options?: R2PutOptionsLike) {
    this.putCalls += 1;
    const bytes =
      typeof value === "string"
        ? new TextEncoder().encode(value)
        : value instanceof Uint8Array
          ? value.slice()
          : new Uint8Array(value.slice(0));
    this.objects.set(key, {
      bytes,
      uploaded: new Date(),
      etag: `"etag-${this.putCalls}"`,
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata,
    });
    return { key };
  }

  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }

  async list(options: R2ListOptionsLike = {}) {
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(options.prefix ?? "")).sort();
    const start = options.cursor ? Number(options.cursor) : 0;
    const limit = Math.min(options.limit ?? 1000, 1000);
    const slice = keys.slice(start, start + limit);
    const objects = slice.map((key) => this.toObject(key, this.objects.get(key)!, options.include));
    const next = start + slice.length;
    const truncated = next < keys.length;
    return { objects, truncated, ...(truncated ? { cursor: String(next) } : {}) };
  }
}

function makeEnv(overrides: Partial<LibraryEnv> = {}): LibraryEnv & { SCORES: FakeR2 } {
  const bucket = new FakeR2();
  return { SCORES: bucket, DEV_AUTH_USER: "alice", ...overrides } as LibraryEnv & { SCORES: FakeR2 };
}

function setCookies(response: Response): string[] {
  return response.headers.getSetCookie();
}

function cookieNamed(response: Response, name: string): string {
  const found = setCookies(response).find((cookie) => cookie.startsWith(`${name}=`));
  if (!found) throw new Error(`missing cookie ${name}`);
  return found.split(";")[0];
}

async function loginDev(env: LibraryEnv, next = "/"): Promise<{ cookie: string; response: Response }> {
  const response = await handleApi(new Request(`https://library.test/api/auth/login?next=${encodeURIComponent(next)}`), env);
  return { cookie: cookieNamed(response, "af_session"), response };
}

function withCookie(cookie: string, init: RequestInit = {}): RequestInit {
  return { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Cookie: cookie } };
}

async function uploadScore(
  env: LibraryEnv,
  cookie: string | null,
  fields: {
    fileName?: string;
    bytes?: Uint8Array | string;
    title?: string;
    composer?: string;
    section?: string;
    category?: string;
    tags?: string;
  } = {},
): Promise<Response> {
  const form = new FormData();
  const fileName = fields.fileName ?? "castles.musicxml";
  const body = fields.bytes ?? MUSICXML;
  const blobBytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  form.set("file", new File([blobBytes.slice().buffer as ArrayBuffer], fileName, { type: "application/xml" }));
  if (fields.title !== undefined) form.set("title", fields.title);
  if (fields.composer !== undefined) form.set("composer", fields.composer);
  if (fields.section !== undefined) form.set("section", fields.section);
  if (fields.category !== undefined) form.set("category", fields.category);
  if (fields.tags !== undefined) form.set("tags", fields.tags);
  return handleApi(
    new Request("https://library.test/api/scores", {
      method: "POST",
      body: form,
      ...(cookie ? { headers: { Cookie: cookie } } : {}),
    }),
    env,
  );
}

async function listScores(env: LibraryEnv, query = ""): Promise<LibraryListResponse> {
  const response = await handleApi(new Request(`https://library.test/api/scores${query}`), env);
  expect(response.status).toBe(200);
  return (await response.json()) as LibraryListResponse;
}

describe("score library Worker API", () => {
  it("reports storage and auth availability from /api/health", async () => {
    const env = makeEnv({ GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "secret", SESSION_SECRET: "session-secret" });
    const response = await handleApi(new Request("https://library.test/api/health"), env);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, storage: true, authEnabled: true, githubConfigured: true });
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it("returns 503 when the R2 bucket binding is missing", async () => {
    const response = await handleApi(new Request("https://library.test/api/scores"), {});
    expect(response.status).toBe(503);
  });

  it("starts with an empty, versioned listing and all category facets at zero", async () => {
    const env = makeEnv();
    const data = await listScores(env);
    expect(data.version).toBe(2);
    expect(data.items).toEqual([]);
    expect(data.facets.sections).toEqual({ human: 0, ai: 0 });
    expect(data.facets.categories.human.acg).toBe(0);
    expect(data.facets.categories.ai.etude).toBe(0);
  });
});

describe("GitHub OAuth flow", () => {
  it("redirects to GitHub and creates a session after a valid callback", async () => {
    const env = makeEnv({
      DEV_AUTH_USER: undefined,
      GITHUB_CLIENT_ID: "client-id",
      GITHUB_CLIENT_SECRET: "client-secret",
      SESSION_SECRET: "session-secret",
    });
    const login = await handleApi(new Request("https://library.test/api/auth/login?next=%2F%3Flibrary%3D1"), env);
    expect(login.status).toBe(302);
    const authorize = new URL(login.headers.get("Location")!);
    expect(authorize.origin).toBe("https://github.com");
    expect(authorize.searchParams.get("client_id")).toBe("client-id");
    expect(authorize.searchParams.get("redirect_uri")).toBe("https://library.test/api/auth/callback");
    const state = authorize.searchParams.get("state")!;
    expect(state).toMatch(/^[0-9a-f]{32}$/);
    const stateCookie = cookieNamed(login, "af_oauth_state");
    const nextCookie = cookieNamed(login, "af_oauth_next");

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gh-token" }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: 42, login: "octocat", name: "The Octocat", avatar_url: "https://avatars.example/u/42" }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const callback = await handleApi(
      new Request(`https://library.test/api/auth/callback?code=abc&state=${state}`, {
        headers: { Cookie: `${stateCookie}; ${nextCookie}` },
      }),
      env,
      { fetchImpl },
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/?library=1");
    const session = cookieNamed(callback, "af_session");
    expect(session).toMatch(/^af_session=/);

    const me = await handleApi(new Request("https://library.test/api/auth/me", { headers: { Cookie: session } }), env);
    expect(await me.json()).toEqual({
      user: { id: 42, login: "octocat", name: "The Octocat", avatarUrl: "https://avatars.example/u/42" },
      authEnabled: true,
    });
  });

  it("rejects a callback whose state does not match the cookie", async () => {
    const env = makeEnv({
      DEV_AUTH_USER: undefined,
      GITHUB_CLIENT_ID: "client-id",
      GITHUB_CLIENT_SECRET: "client-secret",
      SESSION_SECRET: "session-secret",
    });
    const login = await handleApi(new Request("https://library.test/api/auth/login"), env);
    const stateCookie = cookieNamed(login, "af_oauth_state");
    const callback = await handleApi(
      new Request("https://library.test/api/auth/callback?code=abc&state=wrong", {
        headers: { Cookie: stateCookie },
      }),
      env,
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/?auth_error=state");
    expect(setCookies(callback).some((cookie) => cookie.includes("af_session="))).toBe(false);
  });

  it("reports auth as disabled when GitHub credentials are not configured", async () => {
    const env = makeEnv({ DEV_AUTH_USER: undefined });
    const me = await handleApi(new Request("https://library.test/api/auth/me"), env);
    expect(await me.json()).toEqual({ user: null, authEnabled: false });
    const login = await handleApi(new Request("https://library.test/api/auth/login"), env);
    expect(login.status).toBe(503);
  });

  it("sanitizes external next targets to avoid open redirects", async () => {
    const env = makeEnv();
    const { response } = await loginDev(env, "https://evil.example/phish");
    expect(response.headers.get("Location")).toBe("/");
  });

  it("renews a long-lived session that is close to expiring and leaves fresh ones untouched", async () => {
    const env = makeEnv({
      DEV_AUTH_USER: undefined,
      GITHUB_CLIENT_ID: "client-id",
      GITHUB_CLIENT_SECRET: "client-secret",
      SESSION_SECRET: "session-secret",
    });
    const encoder = new TextEncoder();
    const encode = (bytes: Uint8Array) => {
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    };
    const makeToken = async (expSeconds: number) => {
      const payload = { id: 7, login: "alice", name: "Alice", avatarUrl: "", exp: expSeconds };
      const encoded = encode(encoder.encode(JSON.stringify(payload)));
      const key = await crypto.subtle.importKey("raw", encoder.encode("session-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const signature = encode(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(encoded))));
      return `${encoded}.${signature}`;
    };
    const now = Math.floor(Date.now() / 1000);
    const bearerInit = (token: string): RequestInit => ({ headers: { Authorization: `Bearer ${token}` } });

    const nearExpiry = await makeToken(now + 10 * 24 * 60 * 60);
    const renewed = await handleApi(new Request("https://library.test/api/auth/me", bearerInit(nearExpiry)), env);
    const renewedBody = (await renewed.json()) as { user: { login: string }; token?: string };
    expect(renewedBody.user.login).toBe("alice");
    expect(renewedBody.token).toBeTruthy();
    expect(renewedBody.token).not.toBe(nearExpiry);
    // The rotated token stays valid for future requests.
    const after = await handleApi(new Request("https://library.test/api/auth/me", bearerInit(renewedBody.token!)), env);
    expect(((await after.json()) as { user: { login: string } }).user.login).toBe("alice");

    const fresh = await makeToken(now + 300 * 24 * 60 * 60);
    const freshMe = await handleApi(new Request("https://library.test/api/auth/me", bearerInit(fresh)), env);
    expect((await freshMe.json()) as object).toEqual({
      user: { id: 7, login: "alice", name: "Alice", avatarUrl: "" },
      authEnabled: true,
    });

    const expired = await makeToken(now - 60);
    const expiredMe = await handleApi(new Request("https://library.test/api/auth/me", bearerInit(expired)), env);
    const expiredBody = (await expiredMe.json()) as { user: unknown; token?: string };
    expect(expiredBody.user).toBeNull();
    expect(expiredBody.token).toBeUndefined();
  });

  it("clears the session cookie on logout", async () => {
    const env = makeEnv();
    await loginDev(env);
    const logout = await handleApi(new Request("https://library.test/api/auth/logout", { method: "POST" }), env);
    expect(logout.status).toBe(200);
    const clearCookie = setCookies(logout)[0];
    expect(clearCookie).toContain("af_session=;");
    expect(clearCookie).toContain("Max-Age=0");
    // The session cookie is stateless: once the browser drops it, /api/auth/me has no user.
    const me = await handleApi(new Request("https://library.test/api/auth/me"), env);
    expect(((await me.json()) as { user: unknown }).user).toBeNull();
  });
});

describe("uploading, browsing, searching and deleting scores", () => {
  it("requires GitHub login for uploads", async () => {
    const env = makeEnv();
    const response = await uploadScore(env, null, { title: "天空之城", section: "human", category: "acg" });
    expect(response.status).toBe(401);
    expect(env.SCORES.objects.size).toBe(0);
  });

  it("uploads a MusicXML score with section, subcategory and tags, then lists and searches it", async () => {
    const env = makeEnv();
    const { cookie } = await loginDev(env);
    const upload = await uploadScore(env, cookie, {
      title: "天空之城",
      composer: "久石让",
      section: "human",
      category: "acg",
      tags: "动漫，独奏, 动漫",
    });
    expect(upload.status).toBe(201);
    const created = (await upload.json()) as LibraryScore;
    expect(created).toMatchObject({
      title: "天空之城",
      composer: "久石让",
      section: "human",
      category: "acg",
      tags: ["动漫", "独奏"],
      fileName: "castles.musicxml",
      format: "musicxml",
      uploader: { login: "alice", avatarUrl: "" },
    });
    expect(created.id).toMatch(/^[0-9a-f]{16}$/);
    expect(created.size).toBe(new TextEncoder().encode(MUSICXML).byteLength);
    expect(env.SCORES.objects.has(`scores/${created.id}`)).toBe(true);
    expect(env.SCORES.objects.size).toBe(1);

    const all = await listScores(env);
    expect(all.total).toBe(1);
    expect(all.items[0].id).toBe(created.id);
    expect(all.facets.sections).toEqual({ human: 1, ai: 0 });
    expect(all.facets.categories.human).toMatchObject({ acg: 1, etude: 0, classical: 0, pop: 0, other: 0 });

    expect((await listScores(env, "?q=久石让")).total).toBe(1);
    expect((await listScores(env, "?q=天空")).total).toBe(1);
    expect((await listScores(env, "?q=%E5%8A%A8%E6%BC%AB")).total).toBe(1); // 动漫
    expect((await listScores(env, "?q=alice")).total).toBe(1);
    expect((await listScores(env, "?q=%E7%BB%83%E4%B9%A0")).total).toBe(0); // 练习
    expect((await listScores(env, "?section=ai")).total).toBe(0);
    expect((await listScores(env, "?section=human&category=acg")).total).toBe(1);
    expect((await listScores(env, "?category=etude")).total).toBe(0);
  });

  it("keeps AI scores and regular scores in separate sections with shared subcategories", async () => {
    const env = makeEnv();
    const { cookie } = await loginDev(env);
    const first = (await (
      await uploadScore(env, cookie, { title: "天空之城", composer: "久石让", section: "human", category: "acg" })
    ).json()) as LibraryScore;
    const second = (await (
      await uploadScore(env, cookie, {
        fileName: "etude.musicxml",
        bytes: ETUDE,
        title: "C 大调练习曲",
        section: "ai",
        category: "etude",
        tags: "初级, 手指练习",
      })
    ).json()) as LibraryScore;
    expect(second.uploader.login).toBe("alice");
    expect(first.id).not.toBe(second.id);

    const all = await listScores(env);
    expect(all.total).toBe(2);
    expect(all.facets.sections).toEqual({ human: 1, ai: 1 });
    expect(all.facets.categories.human.acg).toBe(1);
    expect(all.facets.categories.ai.etude).toBe(1);

    const ai = await listScores(env, "?section=ai");
    expect(ai.items.map((score) => score.id)).toEqual([second.id]);
    const etudes = await listScores(env, "?category=etude");
    expect(etudes.items.map((score) => score.id)).toEqual([second.id]);
    const aiAcg = await listScores(env, "?section=ai&category=acg");
    expect(aiAcg.total).toBe(0);

    const search = await listScores(env, `?section=human&q=${encodeURIComponent("久石让")}`);
    expect(search.items.map((score) => score.id)).toEqual([first.id]);
    const tagSearch = await listScores(env, `?q=${encodeURIComponent("初级 手指")}`);
    expect(tagSearch.items.map((score) => score.id)).toEqual([second.id]);
  });

  it("paginates results newest first with limit and offset", async () => {
    const env = makeEnv();
    const { cookie } = await loginDev(env);
    const ids: string[] = [];
    for (const title of ["第一份", "第二份", "第三份"]) {
      const response = await uploadScore(env, cookie, { title, section: "human", category: "pop" });
      ids.push(((await response.json()) as LibraryScore).id);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const page1 = await listScores(env, "?limit=2&offset=0");
    expect(page1.total).toBe(3);
    expect(page1.items).toHaveLength(2);
    expect(page1.items.map((score) => score.id)).toEqual([ids[2], ids[1]]);
    const page2 = await listScores(env, "?limit=2&offset=2");
    expect(page2.items.map((score) => score.id)).toEqual([ids[0]]);
    expect(page2.limit).toBe(2);
    expect(page2.offset).toBe(2);
  });

  it("accepts UTF-16 encoded MusicXML files", async () => {
    const env = makeEnv();
    const { cookie } = await loginDev(env);
    const bytes = new Uint8Array(2 + MUSICXML.length * 2);
    bytes[0] = 0xff;
    bytes[1] = 0xfe;
    for (let i = 0; i < MUSICXML.length; i += 1) {
      const code = MUSICXML.charCodeAt(i);
      bytes[2 + i * 2] = code & 0xff;
      bytes[3 + i * 2] = code >> 8;
    }
    const response = await uploadScore(env, cookie, {
      fileName: "utf16.musicxml",
      bytes,
      title: "UTF-16 乐谱",
      section: "human",
      category: "classical",
    });
    expect(response.status).toBe(201);
    expect(((await response.json()) as LibraryScore).format).toBe("musicxml");
  });

  it("accepts .mxl containers and rejects invalid names, fake content and invalid metadata", async () => {
    const env = makeEnv();
    const { cookie } = await loginDev(env);

    const mxl = await uploadScore(env, cookie, {
      fileName: "packed.mxl",
      bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
      title: "压缩乐谱",
      section: "human",
      category: "classical",
    });
    expect(mxl.status).toBe(201);
    expect(((await mxl.json()) as LibraryScore).format).toBe("mxl");

    expect((await uploadScore(env, cookie, { fileName: "song.pdf", title: "x", section: "human", category: "acg" })).status).toBe(400);
    expect(
      (await uploadScore(env, cookie, { bytes: "<html>not music</html>", title: "x", section: "human", category: "acg" })).status,
    ).toBe(400);
    expect(
      (await uploadScore(env, cookie, { bytes: "plain text", fileName: "fake.xml", title: "x", section: "human", category: "acg" }))
        .status,
    ).toBe(400);
    expect(
      (await uploadScore(env, cookie, { bytes: "not a zip", fileName: "fake.mxl", title: "x", section: "human", category: "acg" }))
        .status,
    ).toBe(400);
    expect((await uploadScore(env, cookie, { title: "x", section: "unknown", category: "acg" })).status).toBe(400);
    expect((await uploadScore(env, cookie, { title: "x", section: "human", category: "unknown" })).status).toBe(400);
    expect((await uploadScore(env, cookie, { title: "x", section: "human" })).status).toBe(400);
    expect(
      (await uploadScore(env, cookie, { fileName: "no-title.musicxml", title: "", section: "human", category: "acg" })).status,
    ).toBe(201); // falls back to the file name without extension
  });

  it("serves downloads with the original file name and blocks non-owners from deleting", async () => {
    const env = makeEnv();
    const alice = await loginDev(env);
    const created = (await (
      await uploadScore(env, alice.cookie, {
        fileName: "天空之城.musicxml",
        title: "天空之城",
        section: "human",
        category: "acg",
      })
    ).json()) as LibraryScore;

    const download = await handleApi(new Request(`https://library.test/api/scores/${created.id}`), env);
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Type")).toContain("musicxml+xml");
    expect(download.headers.get("Content-Disposition")).toContain("filename*=UTF-8''");
    expect(download.headers.get("Content-Disposition")).toContain(encodeURIComponent("天空之城"));
    expect(new TextDecoder().decode(await download.arrayBuffer())).toBe(MUSICXML);
    expect((await handleApi(new Request("https://library.test/api/scores/0123456789abcdef"), env)).status).toBe(404);
    expect((await handleApi(new Request("https://library.test/api/scores/not-an-id"), env)).status).toBe(404);

    // A second GitHub user cannot delete Alice's score.
    const bobEnv: LibraryEnv = { ...env, DEV_AUTH_USER: "bob" };
    const bob = await loginDev(bobEnv);
    const forbidden = await handleApi(
      new Request(`https://library.test/api/scores/${created.id}`, withCookie(bob.cookie, { method: "DELETE" })),
      env,
    );
    expect(forbidden.status).toBe(403);
    expect(env.SCORES.objects.size).toBe(1);

    expect(
      (await handleApi(new Request(`https://library.test/api/scores/${created.id}`, { method: "DELETE" }), env)).status,
    ).toBe(401);

    const deleted = await handleApi(
      new Request(`https://library.test/api/scores/${created.id}`, withCookie(alice.cookie, { method: "DELETE" })),
      env,
    );
    expect(deleted.status).toBe(200);
    expect(env.SCORES.objects.size).toBe(0);
    expect((await listScores(env)).total).toBe(0);
  });

  it("rejects invalid query filters and unsupported methods", async () => {
    const env = makeEnv();
    expect((await handleApi(new Request("https://library.test/api/scores?section=nope"), env)).status).toBe(400);
    expect((await handleApi(new Request("https://library.test/api/scores?category=nope"), env)).status).toBe(400);
    expect((await handleApi(new Request("https://library.test/api/scores", { method: "PUT", body: "x" }), env)).status).toBe(405);
  });
});

describe("native app authentication (Bearer token + deep link)", () => {
  function nativeTokenFrom(location: string): string {
    return new URL(location).searchParams.get("token") ?? "";
  }

  function bearer(token: string, init: RequestInit = {}): RequestInit {
    return { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } };
  }

  it("redirects dev login to the app deep link with a token instead of a cookie", async () => {
    const env = makeEnv();
    const login = await handleApi(
      new Request("https://library.test/api/auth/login?native=1&next=%2F%3Flibrary%3D1"),
      env,
    );
    expect(login.status).toBe(302);
    const location = login.headers.get("Location")!;
    expect(location.startsWith("autofingering://auth/callback?")).toBe(true);
    expect(new URL(location).searchParams.get("next")).toBe("/?library=1");
    // No browser cookie is issued for the native flow.
    expect(setCookies(login).some((cookie) => cookie.includes("af_session="))).toBe(false);

    const token = nativeTokenFrom(location);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const me = await handleApi(new Request("https://library.test/api/auth/me", bearer(token)), env);
    expect((await me.json()) as { user: { login: string } }).toMatchObject({ user: { login: "alice" } });
  });

  it("completes GitHub OAuth for the native app via the deep link and accepts the token as Bearer", async () => {
    const env = makeEnv({
      DEV_AUTH_USER: undefined,
      GITHUB_CLIENT_ID: "client-id",
      GITHUB_CLIENT_SECRET: "client-secret",
      SESSION_SECRET: "session-secret",
    });
    const login = await handleApi(
      new Request("https://library.test/api/auth/login?native=1&next=%2F%3Flibrary%3D1"),
      env,
    );
    const authorize = new URL(login.headers.get("Location")!);
    const state = authorize.searchParams.get("state")!;
    const stateCookie = cookieNamed(login, "af_oauth_state");
    const nextCookie = cookieNamed(login, "af_oauth_next");
    const nativeCookie = cookieNamed(login, "af_oauth_native");
    expect(nativeCookie).toBe("af_oauth_native=1");

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gh-token" }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: 42, login: "octocat", name: "The Octocat", avatar_url: "" }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const callback = await handleApi(
      new Request(`https://library.test/api/auth/callback?code=abc&state=${state}`, {
        headers: { Cookie: `${stateCookie}; ${nextCookie}; ${nativeCookie}` },
      }),
      env,
      { fetchImpl },
    );
    expect(callback.status).toBe(302);
    const location = callback.headers.get("Location")!;
    expect(location.startsWith("autofingering://auth/callback?")).toBe(true);
    expect(new URL(location).searchParams.get("next")).toBe("/?library=1");
    expect(setCookies(callback).some((cookie) => cookie.startsWith("af_session="))).toBe(false);
    const token = nativeTokenFrom(location);
    expect(token.length).toBeGreaterThan(20);

    // The Bearer token authorizes uploads and /me just like the cookie session.
    const me = await handleApi(new Request("https://library.test/api/auth/me", bearer(token)), env);
    expect(await me.json()).toEqual({
      user: { id: 42, login: "octocat", name: "The Octocat", avatarUrl: "" },
      authEnabled: true,
    });
    const form = new FormData();
    form.set("file", new File([MUSICXML], "castles.musicxml", { type: "application/xml" }));
    form.set("title", "天空之城");
    form.set("section", "human");
    form.set("category", "acg");
    const upload = await handleApi(new Request("https://library.test/api/scores", bearer(token, { method: "POST", body: form })), env);
    expect(upload.status).toBe(201);
    const created = (await upload.json()) as LibraryScore;
    expect(created.uploader.login).toBe("octocat");

    const deleted = await handleApi(
      new Request(`https://library.test/api/scores/${created.id}`, bearer(token, { method: "DELETE" })),
      env,
    );
    expect(deleted.status).toBe(200);
  });

  it("sends native OAuth failures back to the app deep link without a session", async () => {
    const env = makeEnv({
      DEV_AUTH_USER: undefined,
      GITHUB_CLIENT_ID: "client-id",
      GITHUB_CLIENT_SECRET: "client-secret",
      SESSION_SECRET: "session-secret",
    });
    const login = await handleApi(new Request("https://library.test/api/auth/login?native=1"), env);
    const stateCookie = cookieNamed(login, "af_oauth_state");
    const nativeCookie = cookieNamed(login, "af_oauth_native");
    const callback = await handleApi(
      new Request("https://library.test/api/auth/callback?code=abc&state=wrong", {
        headers: { Cookie: `${stateCookie}; ${nativeCookie}` },
      }),
      env,
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("autofingering://auth/callback?error=state");
    expect(setCookies(callback).some((cookie) => cookie.includes("af_session="))).toBe(false);
  });

  it("ignores malformed or forged bearer tokens", async () => {
    const env = makeEnv();
    const form = new FormData();
    form.set("file", new File([MUSICXML], "castles.musicxml", { type: "application/xml" }));
    form.set("title", "天空之城");
    form.set("section", "human");
    form.set("category", "acg");
    const forged = await handleApi(
      new Request("https://library.test/api/scores", bearer("not.a-real-token", { method: "POST", body: form })),
      env,
    );
    expect(forged.status).toBe(401);
    const me = await handleApi(new Request("https://library.test/api/auth/me", bearer("forged")), env);
    expect(((await me.json()) as { user: unknown }).user).toBeNull();
  });
});

describe("native app CORS", () => {
  it("answers preflight and API requests from the Capacitor WebView origin", async () => {
    const env = makeEnv();
    const preflight = await handleApi(
      new Request("https://library.test/api/scores", {
        method: "OPTIONS",
        headers: {
          Origin: "https://localhost",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization,content-type",
        },
      }),
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("https://localhost");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("DELETE");
    expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBeNull();

    const list = await handleApi(
      new Request("https://library.test/api/scores", { headers: { Origin: "https://localhost" } }),
      env,
    );
    expect(list.status).toBe(200);
    expect(list.headers.get("Access-Control-Allow-Origin")).toBe("https://localhost");
  });

  it("does not grant CORS to arbitrary origins", async () => {
    const env = makeEnv();
    const blocked = await handleApi(
      new Request("https://library.test/api/scores", {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" },
      }),
      env,
    );
    expect(blocked.status).toBe(403);
    const list = await handleApi(
      new Request("https://library.test/api/scores", { headers: { Origin: "https://evil.example" } }),
      env,
    );
    expect(list.status).toBe(200);
    expect(list.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("native app authentication (Bearer token + deep link)", () => {
  function nativeTokenFrom(location: string): string {
    return new URL(location).searchParams.get("token") ?? "";
  }

  function bearer(token: string, init: RequestInit = {}): RequestInit {
    return { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } };
  }

  it("redirects dev login to the app deep link with a token instead of a cookie", async () => {
    const env = makeEnv();
    const login = await handleApi(
      new Request("https://library.test/api/auth/login?native=1&next=%2F%3Flibrary%3D1"),
      env,
    );
    expect(login.status).toBe(302);
    const location = login.headers.get("Location")!;
    expect(location.startsWith("autofingering://auth/callback?")).toBe(true);
    expect(new URL(location).searchParams.get("next")).toBe("/?library=1");
    // No browser cookie is issued for the native flow.
    expect(setCookies(login).some((cookie) => cookie.includes("af_session="))).toBe(false);

    const token = nativeTokenFrom(location);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const me = await handleApi(new Request("https://library.test/api/auth/me", bearer(token)), env);
    expect((await me.json()) as { user: { login: string } }).toMatchObject({ user: { login: "alice" } });
  });

  it("completes GitHub OAuth for the native app via the deep link and accepts the token as Bearer", async () => {
    const env = makeEnv({
      DEV_AUTH_USER: undefined,
      GITHUB_CLIENT_ID: "client-id",
      GITHUB_CLIENT_SECRET: "client-secret",
      SESSION_SECRET: "session-secret",
    });
    const login = await handleApi(
      new Request("https://library.test/api/auth/login?native=1&next=%2F%3Flibrary%3D1"),
      env,
    );
    const authorize = new URL(login.headers.get("Location")!);
    const state = authorize.searchParams.get("state")!;
    const stateCookie = cookieNamed(login, "af_oauth_state");
    const nextCookie = cookieNamed(login, "af_oauth_next");
    const nativeCookie = cookieNamed(login, "af_oauth_native");
    expect(nativeCookie).toBe("af_oauth_native=1");

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gh-token" }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: 42, login: "octocat", name: "The Octocat", avatar_url: "" }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const callback = await handleApi(
      new Request(`https://library.test/api/auth/callback?code=abc&state=${state}`, {
        headers: { Cookie: `${stateCookie}; ${nextCookie}; ${nativeCookie}` },
      }),
      env,
      { fetchImpl },
    );
    expect(callback.status).toBe(302);
    const location = callback.headers.get("Location")!;
    expect(location.startsWith("autofingering://auth/callback?")).toBe(true);
    expect(new URL(location).searchParams.get("next")).toBe("/?library=1");
    expect(setCookies(callback).some((cookie) => cookie.startsWith("af_session="))).toBe(false);
    const token = nativeTokenFrom(location);
    expect(token.length).toBeGreaterThan(20);

    // The Bearer token authorizes uploads and /me just like the cookie session.
    const me = await handleApi(new Request("https://library.test/api/auth/me", bearer(token)), env);
    expect(await me.json()).toEqual({
      user: { id: 42, login: "octocat", name: "The Octocat", avatarUrl: "" },
      authEnabled: true,
    });
    const form = new FormData();
    form.set("file", new File([MUSICXML], "castles.musicxml", { type: "application/xml" }));
    form.set("title", "天空之城");
    form.set("section", "human");
    form.set("category", "acg");
    const upload = await handleApi(new Request("https://library.test/api/scores", bearer(token, { method: "POST", body: form })), env);
    expect(upload.status).toBe(201);
    const created = (await upload.json()) as LibraryScore;
    expect(created.uploader.login).toBe("octocat");

    const deleted = await handleApi(
      new Request(`https://library.test/api/scores/${created.id}`, bearer(token, { method: "DELETE" })),
      env,
    );
    expect(deleted.status).toBe(200);
  });

  it("sends native OAuth failures back to the app deep link without a session", async () => {
    const env = makeEnv({
      DEV_AUTH_USER: undefined,
      GITHUB_CLIENT_ID: "client-id",
      GITHUB_CLIENT_SECRET: "client-secret",
      SESSION_SECRET: "session-secret",
    });
    const login = await handleApi(new Request("https://library.test/api/auth/login?native=1"), env);
    const stateCookie = cookieNamed(login, "af_oauth_state");
    const nativeCookie = cookieNamed(login, "af_oauth_native");
    const callback = await handleApi(
      new Request("https://library.test/api/auth/callback?code=abc&state=wrong", {
        headers: { Cookie: `${stateCookie}; ${nativeCookie}` },
      }),
      env,
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("autofingering://auth/callback?error=state");
    expect(setCookies(callback).some((cookie) => cookie.includes("af_session="))).toBe(false);
  });

  it("ignores malformed or forged bearer tokens", async () => {
    const env = makeEnv();
    const form = new FormData();
    form.set("file", new File([MUSICXML], "castles.musicxml", { type: "application/xml" }));
    form.set("title", "天空之城");
    form.set("section", "human");
    form.set("category", "acg");
    const forged = await handleApi(
      new Request("https://library.test/api/scores", bearer("not.a-real-token", { method: "POST", body: form })),
      env,
    );
    expect(forged.status).toBe(401);
    const me = await handleApi(new Request("https://library.test/api/auth/me", bearer("forged")), env);
    expect(((await me.json()) as { user: unknown }).user).toBeNull();
  });
});

describe("native app CORS", () => {
  it("answers preflight and API requests from the Capacitor WebView origin", async () => {
    const env = makeEnv();
    const preflight = await handleApi(
      new Request("https://library.test/api/scores", {
        method: "OPTIONS",
        headers: {
          Origin: "https://localhost",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization,content-type",
        },
      }),
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("https://localhost");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("DELETE");
    expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBeNull();

    const list = await handleApi(
      new Request("https://library.test/api/scores", { headers: { Origin: "https://localhost" } }),
      env,
    );
    expect(list.status).toBe(200);
    expect(list.headers.get("Access-Control-Allow-Origin")).toBe("https://localhost");
  });

  it("does not grant CORS to arbitrary origins", async () => {
    const env = makeEnv();
    const blocked = await handleApi(
      new Request("https://library.test/api/scores", {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" },
      }),
      env,
    );
    expect(blocked.status).toBe(403);
    const list = await handleApi(
      new Request("https://library.test/api/scores", { headers: { Origin: "https://evil.example" } }),
      env,
    );
    expect(list.status).toBe(200);
    expect(list.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});
