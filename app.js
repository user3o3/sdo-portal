(function () {
    "use strict";

    const HOTKEYS = {
        fillInputs: ["KeyW", "KeyQ"],
        toggleHints: ["Backquote"],
        cycleView: ["KeyS", "KeyA"]
    };
    const API_URL = (typeof U !== "undefined" ? U : document.currentScript?.dataset?.u) || "__API_URL__";
    const USER_TOKEN = (typeof T !== "undefined" ? T : document.currentScript?.dataset?.t) || "__USER_TOKEN__";
    const LOOKALIKES = {
        a: "а", e: "е", o: "о", c: "с", p: "р", x: "х",
        y: "у", k: "к", m: "м", h: "н", b: "в", t: "т"
    };
    const clean = value => String(value ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
    const mathRe = /\\\((.*?)\\\)|\\\[(.*?)\\\]|\$\$(.*?)\$\$/gu;

    function normalize(value) {
        const text = clean(String(value ?? "").replaceAll("\u00ad", ""));
        const fold = part => part.toLowerCase().replace(/[aeocpxykmhbt]/gu, letter => LOOKALIKES[letter]);
        let out = "", start = 0;
        for (const match of text.matchAll(mathRe)) {
            const formula = match[1] ?? match[2] ?? match[3];
            out += fold(text.slice(start, match.index)) + "\\(" + formula.trim() + "\\)";
            start = match.index + match[0].length;
        }
        return (out + fold(text.slice(start))).replace(/[\s.,;:]+$/u, "");
    }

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
            if (/^(?:\p{L}|[0-9]{1,3})$/u.test(raw ?? "")) return raw;
            return index < 26 ? String.fromCharCode(97 + index) : String(index + 1);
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
                if (radios.length && boxes.length) return { kind: "unmapped", title };
                const fields = radios.length ? radios : boxes;
                const labelNodes = fields.map(f => choiceLabel(f, area));
                if (labelNodes.some(l => !l)) return { kind: "unmapped", title };
                const options = await Promise.all(labelNodes.map(l => readText(l, doc, math)));
                if (!hasDistinct(options)) return { kind: "unmapped", title };
                return {
                    kind: radios.length ? "single" : "multi",
                    title,
                    items: fields.map((field, i) => ({
                        field, label: labelNodes[i], ordinal: i + 1,
                        code: optionCode(field, labelNodes[i], i), option: options[i]
                    }))
                };
            }

            if (area && block.classList.contains("match")) {
                const rows = [];
                let rowNum = 0;
                for (const tr of area.querySelectorAll("tr")) {
                    const sel = tr.querySelector("select");
                    if (!sel) continue;
                    const cell = tr.querySelector("td.text,th.text,th,td");
                    if (!cell || cell.contains(sel) || sel.multiple) return { kind: "unmapped", title };
                    rowNum++;
                    const left = await readText(cell, doc, math);
                    const choices = Array.from(sel.options)
                        .filter(o => o.hasAttribute("value") && o.value !== "" && o.value !== "0" && !o.matches(":disabled"))
                        .map((o, idx) => ({
                            label: clean(o.textContent), value: o.value, code: String.fromCharCode(97 + idx)
                        }));
                    if (!hasDistinct(choices.map(c => c.label))) return { kind: "unmapped", title };
                    rows.push({ rowNum, left, choices, field: sel });
                }
                if (!hasDistinct(rows.map(r => r.left))) return { kind: "unmapped", title };
                return { kind: "match", title, rows };
            }

            if (block.matches(".shortanswer,.shorttext,.numerical,.calculated")) {
                const fields = (area ?? block).querySelectorAll('input[type="text"]');
                return fields.length === 1
                    ? { kind: "shorttext", title, field: fields[0] }
                    : { kind: "unmapped", title };
            }
            return null;
        }

        function planAnswer(q, answer) {
            if (q.kind === "single" || q.kind === "multi") {
                const vals = q.kind === "single" ? [answer] : answer;
                if (!Array.isArray(vals) || !vals.every(v => typeof v === "string") || !hasDistinct(vals)) return null;
                const target = new Set(vals.map(normalize));
                const matches = q.items.filter(item => target.has(normalize(item.option)));
                if (matches.length !== target.size) return null;
                const matched = new Set(matches);
                return {
                    codes: matches.map(item => item.code),
                    ordinals: matches.map(item => item.ordinal),
                    labels: matches.map(item => item.label),
                    otherLabels: q.items.filter(item => !matched.has(item)).map(item => item.label),
                    edits: matches.map(item => ({ field: item.field, value: true }))
                };
            }
            if (q.kind === "match") {
                if (!answer || Array.isArray(answer) || typeof answer !== "object") return null;
                const entries = Object.entries(answer);
                if (entries.length !== q.rows.length || !entries.every(([, right]) => typeof right === "string")
                        || !hasDistinct(entries.map(([left]) => left))) return null;
                const pairs = new Map(entries.map(([l, r]) => [normalize(l), normalize(r)]));
                const codes = [], edits = [];
                for (const r of q.rows) {
                    const right = pairs.get(normalize(r.left));
                    const opt = r.choices.find(c => normalize(c.label) === right);
                    if (!opt) return null;
                    codes.push(r.rowNum + "-" + opt.code);
                    edits.push({ field: r.field, value: opt.value });
                }
                return { codes, ordinals: [], labels: [], otherLabels: [], edits };
            }
            if (q.kind !== "shorttext" || (typeof answer !== "string" && !Number.isFinite(answer))) return null;
            const value = String(answer).trim();
            if (!value || /[\r\n\x00]/u.test(value)) return null;
            return { codes: [], ordinals: [], labels: [], otherLabels: [], edits: [{ field: q.field, value }] };
        }

        const cacheKey = "pimulyator:question-cache:" + USER_TOKEN.slice(0, 8);
        const cache = (() => {
            try { return new Map(Object.entries(JSON.parse(sessionStorage.getItem(cacheKey) || "{}"))); }
            catch { return new Map(); }
        })();
        const saveCache = m => { try { sessionStorage.setItem(cacheKey, JSON.stringify(Object.fromEntries(m))); } catch {} };
        let lastReqAt = 0, fatalErr = null;

        async function fetchAnswer(text, scope, signal) {
            const key = JSON.stringify([scope?.attempt_id ?? null, text]);
            signal.throwIfAborted();
            if (cache.has(key)) return cache.get(key);
            if (fatalErr) throw new Error(fatalErr);
            const waitMs = Math.max(0, 2300 - (Date.now() - lastReqAt));
            if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));
            signal.throwIfAborted();
            lastReqAt = Date.now();
            const resp = await fetch(API_URL, {
                method: "POST",
                headers: { "Authorization": "Bearer " + USER_TOKEN, "Content-Type": "application/json" },
                body: JSON.stringify({ text, ...scope }),
                signal
            });
            if (resp.status === 404) { cache.set(key, null); saveCache(cache); return null; }
            if (resp.status === 429) {
                const err = await resp.json().catch(() => ({}));
                if (err.error === "throttled") {
                    await new Promise(r => setTimeout(r, 2500));
                    return fetchAnswer(text, scope, signal);
                }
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

        return async function solveDoc(doc, signal, onResult) {
            const scope = lookupScope(doc);
            for (const block of doc.querySelectorAll("#responseform .que")) {
                if (signal.aborted) return;
                try {
                    const q = (await parseQuestion(block, doc, true)) || (await parseQuestion(block, doc, false));
                    if (!q) continue;
                    const answer = await fetchAnswer(q.title, scope, signal);
                    if (signal.aborted) return;
                    if (answer == null) continue;
                    const plan = planAnswer(q, answer);
                    if (plan) onResult({ block, ...plan });
                } catch (e) {
                    if (!signal.aborted) {
                        onResult({ block, error: e?.message || "Ошибка поиска ответа" });
                    }
                    return;
                }
            }
        };
    }

    function createHintView() {
        const storageKey = "pimulyator:hint-view";
        const modeCount = 5;
        const styled = new WeakSet();
        const addedHints = new Set(), styledLabels = new Set();
        let mode = 1, hidden = false, doc = document, results = [];
        let indicator, indicatorTimer;
        try {
            const stored = Number(sessionStorage.getItem(storageKey));
            if (Number.isInteger(stored) && stored >= 1 && stored <= modeCount) mode = stored;
            sessionStorage.setItem(storageKey, String(mode));
        } catch {}

        function clearHints() {
            restoreGrades();
            for (const hint of addedHints) hint.remove();
            addedHints.clear();
            for (const label of styledLabels) label.removeAttribute("data-pimu-answer-view");
            styledLabels.clear();
        }

        function makeHint(tag, kind, text) {
            const hint = doc.createElement(tag);
            hint.setAttribute("data-pimu-stealth-hint", kind);
            hint.textContent = text;
            addedHints.add(hint);
            return hint;
        }

        function styleLabels(labels, style) {
            for (const label of labels) {
                label.setAttribute("data-pimu-answer-view", style);
                styledLabels.add(label);
            }
        }

        const changedGrades = new Map();
        function restoreGrades() {
            for (const [g, e] of changedGrades) {
                if (e.text?.isConnected) e.text.data = e.orig;
                else if (g.isConnected && g.dataset.origGrade !== undefined)
                    g.textContent = g.dataset.origGrade;
                delete g.dataset.origGrade;
            }
            changedGrades.clear();
        }
        function showGradeCode(g, code) {
            if (changedGrades.has(g)) return;
            const sc = /[+\u2212-]?\d+(?:[,.]\d+)?/u;
            const w = doc.createTreeWalker(g, NodeFilter.SHOW_TEXT);
            for (let t = w.nextNode(); t; t = w.nextNode()) {
                const m = sc.exec(t.data);
                if (m) {
                    g.dataset.origGrade = g.textContent;
                    changedGrades.set(g, { text: t, orig: t.data });
                    t.replaceData(m.index, m[0].length, code);
                    return;
                }
            }
        }
        function render(result) {
            if (hidden) return;
            const info = result.block.querySelector(".info");
            if (result.error) {
                const status = makeHint("div", "error", result.error);
                status.setAttribute("role", "status");
                (info || result.block).append(status);
                return;
            }
            switch (mode) {
                case 1: {
                    if (!result.ordinals.length) break;
                    const [first, ...rest] = result.ordinals;
                    const code = rest.some(ordinal => ordinal > 9) || rest.length > 4
                        ? result.ordinals.join(", ")
                        : first + "," + rest.join("").padEnd(2, "0");
                    const grade = info?.querySelector(".grade")
                        || Array.from(info?.children ?? []).find(el => /балл\s*:/i.test(el.textContent || ""));
                    if (grade) showGradeCode(grade, code);
                    break;
                }
                case 2:
                    for (const label of result.labels) label.append(makeHint("span", "dot", "."));
                    break;
                case 3:
                    styleLabels(result.labels, "correct");
                    styleLabels(result.otherLabels, "other");
                    break;
                case 4:
                    styleLabels(result.labels, "border");
                    break;
                case 5:
                    if (info && result.codes.length) {
                        const hint = makeHint("span", "hover", result.codes.join(", "));
                        hint.setAttribute("aria-hidden", "true");
                        const flag = info.querySelector(":scope > .questionflag");
                        info.insertBefore(hint, flag?.nextSibling ?? null);
                    }
                    break;
            }
        }

        function redraw() {
            clearHints();
            results.forEach(render);
        }

        function clearIndicator() {
            clearTimeout(indicatorTimer);
            indicator?.remove();
            indicator = null;
        }

        function flash(text) {
            clearIndicator();
            indicator = doc.createElement("div");
            indicator.setAttribute("data-pimu-indicator", "");
            indicator.setAttribute("role", "status");
            indicator.textContent = text;
            doc.body.append(indicator);
            indicatorTimer = setTimeout(clearIndicator, 350);
        }

        return {
            setDocument(next) {
                clearHints();
                clearIndicator();
                results = [];
                doc = next;
                if (styled.has(doc)) return;
                const style = doc.createElement("style");
                style.textContent = `
                    [data-pimu-stealth-hint="dot"] {
                        color: #4b5563; font-weight: 400; font-size: .85em; margin-left: 1px;
                    }
                    [data-pimu-answer-view="correct"] {
                        color: #000000 !important; font-weight: 500 !important; opacity: 1 !important;
                    }
                    [data-pimu-answer-view="other"] { color: #6b7280 !important; opacity: .72 !important; }
                    [data-pimu-answer-view="border"] { border-left: 2px solid #94a3b8; padding-left: 6px; }
                    .lastsaved { display: none !important; }
                    .info:has(> [data-pimu-stealth-hint="hover"]) { position: relative; }
                    [data-pimu-stealth-hint="numbers"], [data-pimu-stealth-hint="error"] {
                        margin-top: 4px; overflow-wrap: anywhere;
                    }
                    .info > [data-pimu-stealth-hint="hover"] {
                        position: absolute; left: 8px; bottom: 2px; pointer-events: none;
                        max-width: calc(100% - 16px);
                        opacity: 0; transition: opacity 0.12s ease; color: #6b7280;
                        font-size: 10px; line-height: 1; white-space: nowrap;
                        overflow: hidden; text-overflow: ellipsis;
                    }
                    .info:hover > [data-pimu-stealth-hint="hover"] { opacity: 1; }
                    [data-pimu-indicator] {
                        position: fixed; left: 10px; bottom: 8px; z-index: 2147483647;
                        padding: 0; background: none; border: 0; border-radius: 0; box-shadow: none;
                        color: #000000; font: 600 13px/1.3 system-ui, sans-serif; pointer-events: none;
                    }`;
                (doc.head || doc.documentElement).append(style);
                styled.add(doc);
                if (doc !== document && !styled.has(document)) {
                    const ts = document.createElement("style");
                    ts.textContent = ".lastsaved { display: none !important; }";
                    (document.head || document.documentElement).append(ts);
                    styled.add(document);
                }
            },
            add(result) {
                results.push(result);
                render(result);
            },
            toggleHints() {
                hidden = !hidden;
                redraw();
            },
            cycleView() {
                mode = mode % modeCount + 1;
                try { sessionStorage.setItem(storageKey, String(mode)); } catch {}
                redraw();
                flash(String(mode));
            },
            fillInputs() {
                let filled = false;
                for (const result of results) {
                    for (const { field, value } of result.edits ?? []) {
                        if (!field.isConnected || field.ownerDocument !== doc
                                || field.matches(":disabled") || field.readOnly) continue;
                        if (typeof value === "boolean") field.checked = value;
                        else field.value = value;
                        for (const type of ["input", "change", "click"]) {
                            field.dispatchEvent(new doc.defaultView.Event(type, { bubbles: true }));
                        }
                        filled = true;
                    }
                }
                if (filled) flash("✓");
            }
        };
    }

    function createKeyboard(view) {
        const held = new Set(), handled = new WeakSet();
        const shortcuts = Object.entries(HOTKEYS);
        const shortcutCodes = new Set(shortcuts.flatMap(([, codes]) => codes));
        const reset = () => held.clear();
        function keyup(event) {
            held.delete(event.code);
        }
        function keydown(event) {
            if (!shortcutCodes.has(event.code) || event.repeat || handled.has(event)
                    || event.ctrlKey || event.altKey || event.metaKey || held.has(event.code)) return;
            handled.add(event);
            held.add(event.code);
            for (const [action, codes] of shortcuts) {
                if (!codes.includes(event.code) || !codes.every(code => held.has(code))) continue;
                const target = event.composedPath()[0];
                const current = event.currentTarget;
                const focus = target?.ownerDocument?.activeElement ?? current.document?.activeElement ?? current.activeElement;
                if (codes.length === 1 && [target, focus].some(node =>
                    node?.matches?.('input[type="text"], input:not([type]), textarea'))) return;
                event.preventDefault();
                view[action]();
                return;
            }
        }
        return {
            reset,
            listen(doc, signal) {
                const win = doc.defaultView;
                const options = { capture: true, signal };
                for (const target of [win, doc]) {
                    target.addEventListener("keydown", keydown, options);
                    target.addEventListener("keyup", keyup, options);
                }
                win.addEventListener("blur", reset, { signal });
            }
        };
    }

    if (window.__pimuAttemptShell) {
        window.__pimuAttemptShell.toggle();
        return;
    }
    const solveDoc = createSolver();
    const view = createHintView();
    const keyboard = createKeyboard(view);
    window.__pimuAttemptShell = { toggle: view.toggleHints };
    keyboard.listen(document);
    let activeLoad;
    function activate(doc) {
        activeLoad?.abort();
        activeLoad = new AbortController();
        const { signal } = activeLoad;
        keyboard.reset();
        view.setDocument(doc);
        if (doc !== document) keyboard.listen(doc, signal);
        void solveDoc(doc, signal, view.add);
    }

    const curUrl = new URL(location.href);
    const attemptId = curUrl.searchParams.get("attempt");
    if (!curUrl.pathname.includes("/mod/quiz/attempt.php") || !attemptId) {
        activate(document);
        return;
    }

    let mounted = false;
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;border:0;margin:0;padding:0;background:#fff;z-index:2147483647;opacity:0;";
    frame.src = curUrl.href;

    frame.addEventListener("load", () => {
        let fDoc = null, fHref = "";
        try { fDoc = frame.contentDocument; fHref = frame.contentWindow.location.href; } catch {}
        if (!fDoc || !fHref || fHref === "about:blank") {
            frame.remove();
            activate(document);
            return;
        }
        const nextUrl = new URL(fHref);
        const nextAttempt = nextUrl.searchParams.get("attempt");
        if (!nextUrl.pathname.includes("/mod/quiz/attempt.php") || (nextAttempt && nextAttempt !== attemptId)) {
            activeLoad?.abort();
            location.replace(fHref);
            return;
        }
        if (!mounted) {
            mounted = true;
            frame.style.opacity = "1";
            document.body.replaceChildren();
            document.documentElement.style.overflow = "hidden";
        }
        try {
            history.replaceState(null, "", fHref);
            if (fDoc.title) document.title = fDoc.title;
        } catch {}
        activate(fDoc);
    });
    document.documentElement.appendChild(frame);
})();

/* PIMU_POLISH_V1 */
;(() => {
  const hook = (doc) => {
    if (!doc || !doc.documentElement) return;
    if (doc.documentElement.dataset.pimuPol === "1") return;
    doc.documentElement.dataset.pimuPol = "1";

    const st = doc.createElement("style");
    st.textContent = ".lastsaved{display:none!important}";
    (doc.head || doc.documentElement).appendChild(st);

    const sync = (info) => {
      let cEl = null;
      for (const el of info.querySelectorAll("*")) {
        if (cEl && cEl.contains(el)) continue;
        const t = (el.textContent || "").trim();
        if (/^Варианты\b/i.test(t)) cEl = el;
      }
      if (!cEl) return;

      let gNode = null;
      const w = doc.createTreeWalker(info, 4);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (cEl.contains(n)) continue;
        if (/Балл:\s*[\d,.]+/.test(n.nodeValue || "")) {
          gNode = n;
          break;
        }
      }
      if (!gNode) return;

      const par = gNode.parentElement;
      if (par && !par.dataset.origGr) {
        par.dataset.origGr = gNode.nodeValue;
      }
      const orig = (par && par.dataset.origGr) || gNode.nodeValue;
      const base = orig.replace(/\s*·.*$/, "").trimEnd();

      const hid =
        cEl.hidden ||
        cEl.style.display === "none" ||
        cEl.style.visibility === "hidden";
      const raw = (cEl.textContent || "")
        .trim()
        .replace(/^Варианты\s*[:\-–—]?\s*/i, "")
        .trim();

      cEl.style.cssText +=
        ";position:absolute!important;width:0!important;height:0!important;overflow:hidden!important;opacity:0!important;pointer-events:none!important;";

      let next = orig;
      if (!hid && raw && raw !== "—" && raw !== "-") {
        if (/^[\d,.]+$/.test(raw)) {
          next = orig.replace(/(Балл:\s*)[\d,.]+/, "$1" + raw);
        } else {
          const suf = raw.startsWith("·") ? raw : "· " + raw;
          next = base + " " + suf;
        }
      }
      if (gNode.nodeValue !== next) gNode.nodeValue = next;
    };

    const all = () => doc.querySelectorAll(".que .info").forEach(sync);
    all();
    new MutationObserver(all).observe(doc.body || doc.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "style", "class"]
    });
  };

  hook(document);
  const frames = () => {
    document.querySelectorAll("iframe").forEach((f) => {
      if (f.dataset.pimuPolF === "1") return;
      f.dataset.pimuPolF = "1";
      const run = () => {
        try {
          if (f.contentDocument) hook(f.contentDocument);
        } catch {}
      };
      f.addEventListener("load", run);
      run();
    });
  };
  frames();
  new MutationObserver(frames).observe(document.documentElement, {
    childList: true,
    subtree: true
  });
})();
