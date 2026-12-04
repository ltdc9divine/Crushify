import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import vm from "node:vm";

describe("recipient publication indexing", () => {
  it("adds a noindex meta directive only for exact recipient mode", async () => {
    const source = await readFile(
      new URL("../shared/publication-bootstrap.js", import.meta.url),
      "utf8",
    );
    for (const templateId of [
      "our-universe",
      "love-letter",
      "our-memories",
      "say-yes",
      "distance-means-nothing",
    ]) {
      const html = await readFile(
        new URL(`../templates/${templateId}/index.html`, import.meta.url),
        "utf8",
      );
      assert.match(html, /\/shared\/publication-bootstrap\.js/,
        `Missing publication bootstrap for ${templateId}`);
    }

    function robotsContent(search: string): string | undefined {
      const attributes = new Map<string, string>();
      const meta = {
        setAttribute(name: string, value: string) {
          attributes.set(name, value);
        },
      };
      let appended = false;
      const context = {
        window: {},
        location: { search, hash: "" },
        document: {
          currentScript: { dataset: {} },
          head: {
            querySelector: () => appended ? meta : null,
            append: () => { appended = true; },
          },
          createElement: () => meta,
          body: { append() {}, replaceChildren() {} },
        },
        URLSearchParams,
        URL,
      };

      vm.runInNewContext(source, context);
      return attributes.get("content");
    }

    assert.equal(
      robotsContent("?mode=recipient&publication=g123456789012345678901"),
      "noindex, nofollow",
    );
    assert.equal(
      robotsContent("?publication=g123456789012345678901"),
      "noindex, nofollow",
    );
    assert.equal(robotsContent("?mode=editor"), undefined);
    assert.equal(
      robotsContent("?mode=recipient&publication=g123456789012345678901&preview"),
      undefined,
    );
    assert.equal(
      robotsContent("?mode=editor&publication=g123456789012345678901"),
      "noindex, nofollow",
    );
    assert.equal(
      robotsContent("?mode=editor&mode=recipient&publication=g123456789012345678901"),
      "noindex, nofollow",
    );
    assert.equal(
      robotsContent("?publication=g123456789012345678901&publication=private"),
      undefined,
    );
    assert.equal(robotsContent("?guest=1"), undefined);
    assert.equal(
      robotsContent("?mode=recipient&publication=g123456789012345678901&guest=1"),
      undefined,
    );
    const recipientPublication = "?mode=recipient&publication=g123456789012345678901";
    for (const [guestQuery, expected] of [
      ["&guest=1", undefined],
      ["&guest", "noindex, nofollow"],
      ["&guest=0", "noindex, nofollow"],
      ["&guest=true", "noindex, nofollow"],
      ["", "noindex, nofollow"],
    ] as const) {
      assert.equal(
        robotsContent(`${recipientPublication}${guestQuery}`),
        expected,
        `Unexpected noindex behavior for guest query "${guestQuery}"`,
      );
    }
    assert.equal(robotsContent("?mode=editor&mode=recipient"), undefined);
    assert.equal(robotsContent("?mode=recipient%00"), undefined);
  });
});

describe("customer preview asset resolution", () => {
  it("loads Our Memories cover and chapter images with the preview capability", async () => {
    const source = await readFile(
      new URL("../shared/publication-bootstrap.js", import.meta.url),
      "utf8",
    );
    const assetRequests: Array<{ url: string; authorization: string | null }> = [];
    const window: Record<string, unknown> = {};
    const context = {
      window,
      location: { search: "?preview", hash: "#synthetic-preview-token" },
      document: { currentScript: { dataset: {} }, body: { append() {}, replaceChildren() {} } },
      URLSearchParams,
      URL,
      fetch: async (url: string, options: { headers?: HeadersInit } = {}) => {
        const requestUrl = String(url);
        const authorization = new Headers(options.headers).get("Authorization");
        if (requestUrl === "/api/v1/previews") {
          return {
            ok: true,
            json: async () => ({
              template_id: "our-memories",
              schema_version: 1,
              data: {
                templateId: "our-memories",
                coverImage: "/api/v1/previews/assets/cover",
                chapters: [{
                  photos: [{
                    url: "/api/v1/previews/assets/chapter",
                    caption: "Synthetic memory",
                  }],
                }],
              },
            }),
          };
        }
        assetRequests.push({ url: requestUrl, authorization });
        return { ok: true, blob: async () => new Blob(["synthetic image"]) };
      },
    };

    vm.runInNewContext(source, context);
    const loaded = await (window.loadCrushifyPublication as (
      templateId: string,
    ) => Promise<Record<string, unknown>>)("our-memories");

    assert.equal(window.CRUSHIFY_CUSTOMER_PREVIEW, true);
    assert.equal(assetRequests.length, 2);
    assert.ok(assetRequests.every((request) =>
      request.authorization === "Bearer synthetic-preview-token"));
    assert.equal(typeof loaded.coverImage, "string");
    assert.ok((loaded.coverImage as string).startsWith("blob:"));
    const chapters = loaded.chapters as Array<{ photos: Array<{ url: string }> }>;
    assert.ok(chapters[0].photos[0].url.startsWith("blob:"));
  });
});
