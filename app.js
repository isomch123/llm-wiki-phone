"use strict";
(() => {
  // src/cloud.ts
  var base = "https://www.googleapis.com/drive/v3/files";
  var fields = "id,name,parents,mimeType,sha256Checksum,size";
  var folder = "application/vnd.google-apps.folder";
  var randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, "0")).join("");
  async function hash(text) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
  }
  function safeId(id) {
    if (!/^[\w-]{1,200}$/.test(id)) throw Error("\u65E0\u6548\u6587\u4EF6 ID");
    return id;
  }
  var Cloud = class {
    constructor(token, send) {
      this.token = token;
      this.send = send;
    }
    async get(url) {
      const data = await this.send(url, "GET", { Authorization: "Bearer " + this.token });
      return new TextDecoder("utf-8", { fatal: true }).decode(data);
    }
    async list(query) {
      const rows = [];
      let pageToken = "";
      do {
        const params2 = new URLSearchParams({ q: "trashed=false and 'me' in owners and " + query, fields: "nextPageToken,incompleteSearch,files(" + fields + ")", pageSize: "1000" });
        if (pageToken) params2.set("pageToken", pageToken);
        const data = JSON.parse(await this.get(base + "?" + params2));
        if (data.incompleteSearch || rows.length > 1e4) throw Error("\u76EE\u5F55\u6E05\u5355\u4E0D\u5B8C\u6574\u6216\u8FC7\u5927");
        rows.push(...data.files || []);
        pageToken = data.nextPageToken;
      } while (pageToken);
      return rows;
    }
    async libraries() {
      const configs = await this.list("name='config.yaml'");
      const libs = [];
      for (const c of configs) {
        if (!c.parents?.length || Number(c.size) > 16e3) continue;
        try {
          const cfg = JSON.parse(await this.text(c));
          if (typeof cfg.enabled !== "boolean" || typeof cfg.agent !== "string" || !cfg.name) continue;
          libs.push({ ...c, name: cfg.name, id: safeId(c.parents[0]) });
        } catch (e) {
          if (!(e instanceof SyntaxError)) throw e;
        }
      }
      return libs;
    }
    children(id) {
      return this.list("'" + safeId(id) + "' in parents");
    }
    async layout(id) {
      const children = await this.children(id);
      const find = (name) => children.find((x) => x.name === name && x.mimeType === folder)?.id;
      const wiki = find("wiki"), raw = find("raw");
      if (!wiki || !raw) throw Error("\u8BE5\u77E5\u8BC6\u5E93\u672A\u53D1\u5E03\u5B8C\u6574");
      return { wiki, raw, requests: find("requests") };
    }
    async pages(wiki) {
      const files = [];
      for (const e of await this.children(wiki)) {
        if (e.mimeType === folder && ["sources", "articles", "concepts", "outputs"].includes(e.name))
          files.push(...await this.children(e.id));
        else if (e.name === "INDEX.md") files.push(e);
      }
      return files.filter((e) => e.sha256Checksum && /^[^\x00-\x1f/\\:*?"<>|]+\.md$/i.test(e.name) && !e.name.startsWith("."));
    }
    async text(e) {
      if (Number(e.size) > 8e6 || !e.sha256Checksum) throw Error("\u8D44\u6599\u8FC7\u5927\u6216\u7F3A\u5931\u6821\u9A8C\u503C");
      const text = await this.get(base + "/" + safeId(e.id) + "?alt=media");
      if (await hash(text) !== e.sha256Checksum) throw Error("\u4E91\u7AEF\u8D44\u6599\u5DF2\u53D8\u66F4\uFF0C\u8BF7\u5237\u65B0");
      return text;
    }
    async upload(parent, name, file) {
      if (file.size > 8 * 1024 * 1024 || !file.size) throw Error("\u8BF7\u9009\u62E9 8 MiB \u5185\u7684\u975E\u7A7A\u6587\u4EF6\uFF0C\u5927\u6587\u4EF6\u8BF7\u7528 Drive \u4E0A\u4F20");
      const boundary = randomId();
      const body = await new Blob([
        "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n",
        JSON.stringify({ name, parents: [safeId(parent)] }),
        "\r\n--" + boundary + "\r\nContent-Type: " + (file.type || "text/plain") + "\r\n\r\n",
        file,
        "\r\n--" + boundary + "--\r\n"
      ]).arrayBuffer();
      const data = await this.send(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart",
        "POST",
        { Authorization: "Bearer " + this.token, "Content-Type": "multipart/related; boundary=" + boundary },
        body
      );
      return JSON.parse(new TextDecoder().decode(data)).id;
    }
    async job(parent, question, prefix = "") {
      if (question !== void 0 && (!question.trim() || question.length > 4e3)) throw Error("\u8BF7\u586B\u5199 1\u20134000 \u5B57\u95EE\u9898");
      return this.upload(parent, "job-" + randomId() + ".json", new Blob([JSON.stringify({ action: question === void 0 ? "compile" : "ask", question, prefix })]));
    }
    async results(folderId) {
      const rows = await this.children(folderId);
      const result = new Map(rows.map((r) => [r.name, r]));
      const messages = [];
      for (const job of rows.filter((r) => r.name.startsWith("job-")).slice(0, 10)) {
        const reply = result.get("result-" + job.id + ".json") || result.get("progress-" + job.id + ".json");
        const req = JSON.parse(await this.text(job));
        const data = reply ? JSON.parse(await this.text(reply)) : { message: "\u7B49\u5F85 Mac" };
        messages.push([req.action === "compile" ? "\u540C\u6B65\u5E76\u7F16\u8BD1" : req.question, data.message, data.sync, data.answer, ...(data.citations || []).map((c) => c.title + " \xB7 " + c.quote)].filter(Boolean).join("\n"));
      }
      return messages;
    }
  };
  function encode(buf) {
    return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function decode(s) {
    return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  }
  async function seal(pub, token) {
    const rsa = await crypto.subtle.importKey("spki", decode(pub), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(token));
    const wrapped = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, rsa, await crypto.subtle.exportKey("raw", key));
    return [encode(wrapped), encode(iv.buffer), encode(body)].join(".");
  }
  function mount(root, client, sync) {
    root.replaceChildren();
    function el(parent, type, text = "") {
      const node = document.createElement(type);
      node.textContent = text;
      parent.append(node);
      return node;
    }
    const status = el(root, "p", "\u6B63\u5728\u8BFB\u53D6\u77E5\u8BC6\u5E93\u2026");
    status.setAttribute("role", "status");
    const choose = el(root, "select");
    choose.setAttribute("aria-label", "\u9009\u62E9\u77E5\u8BC6\u5E93");
    const area = el(root, "section");
    let busy = false;
    async function run(fn) {
      if (busy) return;
      busy = true;
      choose.disabled = true;
      status.textContent = "\u5904\u7406\u4E2D\u2026";
      try {
        status.textContent = await fn();
      } catch (e) {
        status.textContent = String(e);
      } finally {
        busy = false;
        choose.disabled = false;
      }
    }
    function button2(parent, label, fn) {
      const b = el(parent, "button", label);
      b.onclick = () => void run(fn);
    }
    async function open() {
      area.replaceChildren();
      const id = choose.value;
      const { wiki, raw, requests } = await client.layout(id);
      const files = await client.pages(wiki);
      const actions = el(area, "div");
      button2(actions, "\u5237\u65B0", open);
      if (sync) button2(actions, "\u540C\u6B65\u5230\u672C\u5730", () => sync(id, files));
      const link = el(actions, "a", "\u6253\u5F00\u539F\u4EF6\u76EE\u5F55 \u2197");
      link.href = "https://drive.google.com/drive/folders/" + safeId(raw);
      link.target = "_blank";
      link.rel = "noreferrer";
      const input = el(area, "input");
      input.type = "file";
      input.accept = ".md,.txt,.pdf,.markdown";
      button2(area, "\u4E0A\u4F20\u5230 raw", async () => {
        const f = input.files?.[0];
        if (!f || !/\.(md|txt|pdf|markdown)$/i.test(f.name)) throw Error("\u8BF7\u9009\u62E9\u8D44\u6599");
        await client.upload(raw, f.name, f);
        input.value = "";
        return "\u5DF2\u4E0A\u4F20";
      });
      if (requests) {
        const block = el(area, "details");
        el(block, "summary", "\u7F16\u8BD1\u4E0E\u95EE\u7B54");
        const prefix = el(block, "input");
        prefix.placeholder = "\u9650\u5B9A\u76EE\u5F55\uFF0C\u53EF\u7559\u7A7A";
        const q = el(block, "textarea");
        q.placeholder = "\u5411\u5DF2\u540C\u6B65\u8D44\u6599\u63D0\u95EE";
        q.maxLength = 4e3;
        const log = el(block, "article");
        button2(block, "\u53D1\u9001\u95EE\u9898", async () => {
          await client.job(requests, q.value, prefix.value.trim());
          q.value = "";
          return "\u5DF2\u6392\u961F\uFF0C\u8BF7\u5237\u65B0\u7ED3\u679C";
        });
        button2(block, "\u540C\u6B65\u5E76\u7F16\u8BD1", async () => {
          await client.job(requests);
          return "\u5DF2\u6392\u961F\uFF0C\u7B49\u5F85 Mac \u6267\u884C";
        });
        button2(block, "\u5237\u65B0\u7ED3\u679C", async () => {
          log.textContent = (await client.results(requests)).join("\n\n");
          return "\u5DF2\u5237\u65B0\u6700\u8FD1\u4EFB\u52A1";
        });
      }
      const filter = el(area, "input");
      filter.placeholder = "\u6309\u6807\u9898\u641C\u7D22";
      const preview = el(area, "article"), list = el(area, "div");
      filter.oninput = () => {
        list.replaceChildren();
        for (const f of files.filter((f2) => f2.name.toLowerCase().includes(filter.value.toLowerCase()))) {
          button2(list, f.name, async () => {
            const text = await client.text(f);
            preview.textContent = text;
            const url = text.match(/\[Google Drive 原件\]\((https:\/\/drive\.google\.com\/open\?id=[\w-]+)\)/)?.[1];
            if (url) {
              const a = el(preview, "a", "\u6253\u5F00\u4E91\u7AEF\u539F\u4EF6 \u2197");
              a.href = url;
              a.target = "_blank";
              a.rel = "noreferrer";
            }
            preview.scrollIntoView();
            return f.name;
          });
        }
      };
      filter.dispatchEvent(new Event("input"));
      return files.length + " \u4E2A\u77E5\u8BC6\u9875";
    }
    choose.onchange = () => void run(open);
    void run(async () => {
      const libs = await client.libraries();
      for (const lib of libs) el(choose, "option", lib.name).value = lib.id;
      return libs.length ? open() : "\u6CA1\u6709\u627E\u5230\u77E5\u8BC6\u5E93\uFF0C\u8BF7\u786E\u8BA4\u8D26\u53F7\u53CA Google Cloud \u9879\u76EE";
    });
  }

  // phone/web.ts
  var login = document.getElementById("login");
  var app = document.getElementById("app");
  function button(label, callback) {
    const b = document.createElement("button");
    b.textContent = label;
    b.onclick = callback;
    login.append(b);
  }
  var params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, "", location.pathname);
  var scope = "https://www.googleapis.com/auth/drive.file";
  async function boot() {
    if (self !== top || !isSecureContext) throw Error("\u8BF7\u76F4\u63A5\u6253\u5F00 HTTPS \u7AD9\u70B9");
    const client_id = window.GOOGLE_CLIENT_ID;
    if (!client_id?.endsWith(".apps.googleusercontent.com")) throw Error("\u90E8\u7F72\u8005\u8BF7\u5728 config.js \u586B\u5199 Web \u5BA2\u6237\u7AEF ID");
    const pub = params.get("pair") || "";
    if (params.has("error")) throw Error("Google \u6388\u6743\u672A\u5B8C\u6210");
    if (!params.has("access_token")) {
      if (pub) {
        const code = (await hash(pub)).slice(0, 8);
        login.textContent = "\u8BF7\u6838\u5BF9 Obsidian \u4E2D\u7684\u914D\u5BF9\u7801 " + code + "\u3002\u4EC5\u5728\u81EA\u5DF1\u53D1\u8D77\u4E14\u914D\u5BF9\u7801\u76F8\u540C\u65F6\u7EE7\u7EED\u3002";
      } else login.textContent = "\u767B\u5F55\u540E\u6D4F\u89C8\u5DF2\u53D1\u5E03\u7684\u8D44\u6599\uFF0C\u4EE4\u724C\u4EC5\u5728\u5F53\u524D\u9875\u9762\u4F7F\u7528\u3002";
      button(pub ? "\u914D\u5BF9\u7801\u4E00\u81F4\uFF0C\u6388\u6743 Obsidian" : "\u4F7F\u7528 Google \u767B\u5F55", () => {
        const state = randomId();
        sessionStorage.setItem("pending", JSON.stringify({ state, pub, time: Date.now() }));
        location.assign("https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
          client_id,
          scope,
          state,
          response_type: "token",
          redirect_uri: location.href,
          prompt: "select_account"
        }));
      });
      return;
    }
    const pending = JSON.parse(sessionStorage.getItem("pending") || "null");
    sessionStorage.removeItem("pending");
    if (!pending || pending.state !== params.get("state") || Date.now() - pending.time > 6e5 || !(params.get("scope") || "").split(" ").includes(scope)) throw Error("\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u53D1\u8D77");
    const token = params.get("access_token");
    params.delete("access_token");
    if (pending.pub) {
      const packet = await seal(pending.pub, token);
      login.textContent = "\u6388\u6743\u5B8C\u6210\uFF0C\u8BF7\u8FD4\u56DE\u53D1\u8D77\u767B\u5F55\u7684 Obsidian \u5E93\u3002";
      button("\u8FD4\u56DE Obsidian", () => location.assign("obsidian://llm-wiki-drive?data=" + packet));
      return;
    }
    button("\u65AD\u5F00\u767B\u5F55", () => location.reload());
    mount(app, new Cloud(token, async (url, method, headers, body) => {
      const response = await fetch(url, { method, headers, body, redirect: "error", cache: "no-store" });
      if (!response.ok) throw Error(response.status === 401 ? "\u6388\u6743\u5230\u671F\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55" : "Drive \u8BF7\u6C42\u5931\u8D25 " + response.status);
      return response.arrayBuffer();
    }));
  }
  boot().catch((e) => {
    login.textContent = String(e);
    button("\u91CD\u65B0\u767B\u5F55", () => location.reload());
  });
})();
