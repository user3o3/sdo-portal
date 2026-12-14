(function () {
    "use strict";

    const API_URL = (typeof U !== "undefined" ? U : document.currentScript?.dataset?.u) || "__API_URL__";
    const USER_TOKEN = (typeof T !== "undefined" ? T : document.currentScript?.dataset?.t) || "__USER_TOKEN__";

    function lookupScope(doc) {
        const {searchParams} = new URL(doc.URL);
        const attempt = searchParams.get("attempt") || doc.querySelector('input[name="attempt"]')?.value;
        const attemptId = (attempt || "").trim();
        if (!/^[0-9]{1,20}$/u.test(attemptId) || !/[1-9]/u.test(attemptId)) return null;
        const cm = searchParams.get("cmid") || doc.body?.className.match(/(?:^|\s)cmid-([0-9]+)(?:$|\s)/u)?.[1];
        const cmid = /^[0-9]{1,20}$/u.test(cm || "") && /[1-9]/u.test(cm) ? cm.replace(/^0+/u, "") : null;
        return {attempt_id: attemptId.replace(/^0+/u, ""), cmid};
    }

    function createSolver() {
        const clean = v => String(v ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
        const mathRe = /\\\((.*?)\\\)|\\\[(.*?)\\\]|\$\$(.*?)\$\$/gu;

        function normalize(v) {
            const text = clean(v);
            let out = "", start = 0;
            for (const m of text.matchAll(mathRe)) {
                const f = m[1] ?? m[2] ?? m[3];
                out += text.slice(start, m.index).toLowerCase() + "\\(" + f.trim() + "\\)";
                start = m.index + m[0].length;
            }
            return out + text.slice(start).toLowerCase();
        }

        const hasDistinct = vals => {
            const keys = vals.map(normalize);
            return keys.length > 0 && keys.every(Boolean) && new Set(keys).size === keys.length;
        };

        const imgMap = new Map();
        function imgId(src, baseURI) {
            if (!URL.canParse(src, baseURI)) return src;
            const u = new URL(src, baseURI);
            if (!u.pathname.includes("pluginfile.php")) return u.href;
            const path = u.searchParams.get("file") ?? u.pathname.split("pluginfile.php", 2)[1];
            const parts = path?.match(/^(\/\d+\/(?:question\/(?:questiontext|answer)|qtype_match\/subquestion))\/\d+\/\d+(\/.*)$/u);
            return parts ? u.origin + "/pluginfile.php" + parts[1] + "{usage/slot}" + parts[2] : u.href;
        }

        function imgMarker(src, baseURI) {
            const id = imgId(src, baseURI);
            if (!imgMap.has(id)) {
                imgMap.set(id, crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)).then(buf => {
                    const hex = Array.from(new Uint8Array(buf).slice(0, 6), b => b.toString(16).padStart(2, "0"));
                    return "[изображение " + hex.join("") + "]";
                }));
            }
            return imgMap.get(id);
        }

        function restoreMath(copy, doc) {
            for (const s of copy.querySelectorAll('script[type^="math/tex"]')) {
                let prev = s.previousElementSibling;
                while (prev?.matches(".MathJax,.MathJax_Preview,.MathJax_Display,.MathJax_SVG,.MathJax_CHTML")) {
                    const p = prev.previousElementSibling;
                    prev.remove();
                    prev = p;
                }
                s.replaceWith(doc.createTextNode(" \\(" + s.textContent + "\\) "));
            }
            for (const m of copy.querySelectorAll("mjx-container,[data-tex]")) {
                const tex = m.getAttribute("data-tex") ?? m.querySelector('annotation[encoding="application/x-tex" i]')?.textContent;
                if (tex) m.replaceWith(doc.createTextNode(" \\(" + tex + "\\) "));
            }
        }

        async function readText(node, doc, math = true) {
            const copy = node.cloneNode(true);
            if (math) restoreMath(copy, doc);
            for (const el of copy.querySelectorAll(
                ".answernumber,.accesshide,.sr-only,.visually-hidden,.feedbackimage,.feedback,script,style,[data-pimu-stealth-hint]"
            )) el.remove();
            const baseURI = doc.baseURI;
            await Promise.all(Array.from(copy.querySelectorAll("img[src],img[data-src]"), async img => {
                const src = img.getAttribute("data-src") || img.getAttribute("src");
                if (!src) return;
                const mark = await imgMarker(src, baseURI);
                img.replaceWith(doc.createTextNode(" " + (img.getAttribute("alt") || "") + " " + mark + " "));
            }));
            const parts = [];
            const walker = doc.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
            for (let n = walker.nextNode(); n; n = walker.nextNode()) {
                if (n.nodeValue.trim()) parts.push(n.nodeValue.trim());
            }
            return clean(parts.join(" "));
        }

        function choiceLabel(field, answer) {
            const lbl = Array.from(field.labels ?? []).find(c => answer.contains(c)) ??
                Array.from(answer.querySelectorAll('[data-region="answer-label"]')).find(c => c.id === field.id + "_label") ??
                field.closest(".r0,.r1")?.querySelector('.flex-fill,[data-region="answer-label"]');
            return lbl?.querySelector(".flex-fill") ?? lbl;
        }

        function optionCode(field, labelNode, index) {
            const row = field.closest(".r0,.r1") || labelNode?.parentElement;
            const numEl = row?.querySelector(".answernumber") || labelNode?.querySelector(".answernumber");
            const raw = numEl?.textContent?.replace(/[.\s):]+$/g, "").trim();
            return raw || String.fromCharCode(97 + index);
        }

        async function parseQuestion(block, doc, math = true) {
            if (block.classList.contains("description")) return null;
            const stem = block.querySelector(".qtext");
            if (!stem) return null;
            const area = block.querySelector(".formulation .answer,.answer");
            const title = await readText(stem, doc, math);
            if (!title) return null;

            const radios = Array.from(area?.querySelectorAll('input[type="radio"]:not([value="-1"])') ?? []);
            const boxes = Array.from(area?.querySelectorAll('input[type="checkbox"]') ?? []);
            if (radios.length || boxes.length) {
                if (radios.length && boxes.length) return null;
                const fields = radios.length ? radios : boxes;
                const labelNodes = fields.map(f => choiceLabel(f, area));
                if (labelNodes.some(l => !l)) return null;
                const options = await Promise.all(labelNodes.map(l => readText(l, doc, math)));
                if (!hasDistinct(options)) return null;
                return {
                    kind: radios.length ? "single" : "multi",
                    title,
                    items: fields.map((f, i) => ({ code: optionCode(f, labelNodes[i], i), option: options[i] }))
                };
            }

            if (area && block.classList.contains("match")) {
                const rows = [];
                let rowNum = 0;
                for (const tr of area.querySelectorAll("tr")) {
                    const sel = tr.querySelector("select");
                    if (!sel) continue;
                    const cell = tr.querySelector("td.text,th.text,th,td");
                    if (!cell || cell.contains(sel) || sel.multiple) return null;
                    rowNum++;
                    const left = await readText(cell, doc, math);
                    const choices = Array.from(sel.options)
                        .filter(o => o.hasAttribute("value") && o.value !== "" && o.value !== "0" && !o.matches(":disabled"))
                        .map((o, idx) => ({ label: clean(o.textContent), code: String.fromCharCode(97 + idx) }));
                    if (!hasDistinct(choices.map(c => c.label))) return null;
                    rows.push({ rowNum, left, choices });
                }
                if (!hasDistinct(rows.map(r => r.left))) return null;
                return { kind: "match", title, rows };
            }

            if (block.matches(".shortanswer,.shorttext")) {
                const fields = (area ?? stem).querySelectorAll('input[type="text"]');
                if (fields.length === 1) return { kind: "shorttext", title };
            }
            return null;
        }

        function formatStealthHint(q, answer) {
            if (q.kind === "single" || q.kind === "multi") {
                const vals = q.kind === "single" ? [answer] : answer;
                if (!Array.isArray(vals) || !vals.every(v => typeof v === "string") || !hasDistinct(vals)) return null;
                const target = new Set(vals.map(normalize));
                if (!Array.from(target).every(v => q.items.some(it => normalize(it.option) === v))) return null;
                const codes = q.items.filter(it => target.has(normalize(it.option))).map(it => it.code);
                return codes.length ? codes.join(", ") : null;
            }
            if (q.kind === "match") {
                if (!answer || Array.isArray(answer) || typeof answer !== "object") return null;
                const entries = Object.entries(answer);
                if (entries.length !== q.rows.length || !hasDistinct(entries.map(([l]) => l))) return null;
                const pairs = new Map(entries.map(([l, r]) => [normalize(l), normalize(r)]));
                const out = [];
                for (const r of q.rows) {
                    const right = pairs.get(normalize(r.left));
                    const opt = r.choices.find(c => normalize(c.label) === right);
                    if (!opt) return null;
                    out.push(r.rowNum + "-" + opt.code);
                }
                return out.join(", ");
            }
            if (typeof answer !== "string" || !answer.trim() || /[\r\n\x00]/u.test(answer)) return null;
            return clean(answer);
        }

        const cacheKey = "pimulyator:api-cache:" + USER_TOKEN.slice(0, 8);
        const cache = (() => {
            try { return new Map(Object.entries(JSON.parse(sessionStorage.getItem(cacheKey) || "{}"))); }
            catch { return new Map(); }
        })();
        const saveCache = m => { try { sessionStorage.setItem(cacheKey, JSON.stringify(Object.fromEntries(m))); } catch {} };
        let lastReqAt = 0, fatalErr = null;

        async function fetchAnswer(text, scope) {
            const key = JSON.stringify([scope?.attempt_id ?? null, normalize(text)]);
            if (cache.has(key)) return cache.get(key);
            if (fatalErr) throw new Error(fatalErr);
            const waitMs = Math.max(0, 2300 - (Date.now() - lastReqAt));
            if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));
            lastReqAt = Date.now();
            const resp = await fetch(API_URL, {
                method: "POST",
                headers: { "Authorization": "Bearer " + USER_TOKEN, "Content-Type": "application/json" },
                body: JSON.stringify({ text, ...scope })
            });
            if (resp.status === 404) { cache.set(key, null); saveCache(cache); return null; }
            if (resp.status === 429) {
                const err = await resp.json().catch(() => ({}));
                if (err.error === "throttled") { await new Promise(r => setTimeout(r, 2500)); lastReqAt = Date.now(); return fetchAnswer(text, scope); }
                fatalErr = err.error === "attempt_limit_reached" ? "Лимит попыток исчерпан." : "—";
                throw new Error(fatalErr);
            }
            if (resp.status === 400 && (await resp.json().catch(() => ({}))).error === "attempt_id_required") {
                fatalErr = "Требуется номер попытки.";
                throw new Error(fatalErr);
            }
            if (resp.status === 401 || resp.status === 403) { fatalErr = "×"; throw new Error(fatalErr); }
            if (!resp.ok) throw new Error("!");
            const ans = (await resp.json()).answer ?? null;
            cache.set(key, ans); saveCache(cache); return ans;
        }

        function setStealthNote(block, doc, text, hidden) {
            const info = block.querySelector(".info");
            if (!info) return;
            let el = info.querySelector("[data-pimu-stealth-hint]");
            if (!text) { if (el) el.remove(); return; }
            if (!el) {
                el = doc.createElement("div");
                el.setAttribute("data-pimu-stealth-hint", "1");
                el.style.cssText = "margin-top:4px;font-size:11px;line-height:1.25;color:#6c757d;opacity:0.78;user-select:none;word-break:break-word;";
                info.appendChild(el);
            }
            el.hidden = !!hidden;
            el.textContent = text;
        }

        return async function solveDoc(doc, hidden = false) {
            const scope = lookupScope(doc);
            for (const block of doc.querySelectorAll("#responseform .que")) {
                try {
                    const q = (await parseQuestion(block, doc, true)) || (await parseQuestion(block, doc, false));
                    if (!q) continue;
                    const ans = await fetchAnswer(q.title, scope);
                    if (ans == null) continue;
                    const hint = formatStealthHint(q, ans);
                    if (hint) setStealthNote(block, doc, hint, hidden);
                } catch (e) {
                    setStealthNote(block, doc, e.message || "!", hidden);
                    return;
                }
            }
        };
    }

    const solveDoc = createSolver();
    const curUrl = new URL(location.href);
    const attemptId = curUrl.searchParams.get("attempt");
    if (!curUrl.pathname.includes("/mod/quiz/attempt.php") || !attemptId) { solveDoc(document, false); return; }
    if (window.__pimuAttemptShell) { window.__pimuAttemptShell.toggle(); return; }

    let hintsHidden = false, activeDoc = document, mounted = false;
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;border:0;margin:0;padding:0;background:#fff;z-index:2147483647;opacity:0;";
    frame.src = curUrl.href;
    document.documentElement.appendChild(frame);

    frame.addEventListener("load", () => {
        let fDoc = null, fHref = "";
        try { fDoc = frame.contentDocument; fHref = frame.contentWindow.location.href; } catch {}
        if (!fDoc || !fHref || fHref === "about:blank") { frame.remove(); solveDoc(document, hintsHidden); return; }
        const nextUrl = new URL(fHref);
        const nextAttempt = nextUrl.searchParams.get("attempt");
        if (!nextUrl.pathname.includes("/mod/quiz/attempt.php") || (nextAttempt && nextAttempt !== attemptId)) { location.replace(fHref); return; }
        if (!mounted) { mounted = true; frame.style.opacity = "1"; if (document.body) document.body.innerHTML = ""; document.documentElement.style.overflow = "hidden"; }
        try { history.replaceState(null, "", fHref); if (fDoc.title) document.title = fDoc.title; } catch {}
        activeDoc = fDoc;
        solveDoc(fDoc, hintsHidden);
    });

    window.__pimuAttemptShell = {
        toggle() { hintsHidden = !hintsHidden; activeDoc.querySelectorAll("[data-pimu-stealth-hint]").forEach(el => { el.hidden = hintsHidden; }); }
    };
})();
