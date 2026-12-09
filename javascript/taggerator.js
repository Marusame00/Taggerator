(function () {
    var PROMPT_IDS = [
        "txt2img_prompt",
        "txt2img_neg_prompt",
        "img2img_prompt",
        "img2img_neg_prompt",
        "hires_prompt",
        "hires_neg_prompt",
    ];
    var MAX_TAGS = 200;
    var MAX_TAG_LEN = 80;
    var DEBOUNCE_MS = 300;

    // Did a newline sit between two split tokens? True for "1girl,\nsolo" and
    // "a\nBREAK", false for "a, b" or "a BREAK b". Rebuild uses this to put
    // Enter-separated prompt lines back together instead of bunching them.
    function gapHasNewline(a, b) {
        var tailWs = a.match(/\s+$/);
        if (tailWs !== null && tailWs[0].indexOf("\n") !== -1) return true;
        var leadWs = b.match(/^\s+/);
        if (leadWs !== null && leadWs[0].indexOf("\n") !== -1) return true;
        return false;
    }

    var dragFrom = null;
    var hoverChip = null;
    var fields = [];

    function getApp() {
        if (typeof window.gradioApp === "function") {
            var app = window.gradioApp();
            if (app && typeof app.getElementById === "function") {
                return app;
            }
        }
        return document;
    }

    function fireInput(target) {
        if (typeof window.updateInput === "function") {
            window.updateInput(target);
            return;
        }
        var e = new Event("input", { bubbles: true });
        Object.defineProperty(e, "target", { value: target });
        target.dispatchEvent(e);
    }

    function markSynced(textarea, value) {
        for (var i = 0; i < fields.length; i++) {
            if (fields[i].textarea === textarea) fields[i].lastValue = value;
        }
    }

    // External changes (e.g. "use prompt from preview image", other extensions)
    // often set textarea.value without firing any input event. Watch the real
    // value and re-render whenever it drifts from what we last rendered.
    function pollExternalChanges() {
        if (dragFrom !== null) return;
        for (var i = 0; i < fields.length; i++) {
            var f = fields[i];
            if (!f.textarea.isConnected) {
                fields.splice(i, 1);
                i--;
                continue;
            }
            if (f.textarea.value !== f.lastValue) {
                f.lastValue = f.textarea.value;
                renderTags(f.textarea, f.container);
            }
        }
    }

    function splitPromptTags(text) {
        var parts = [];
        var stack = [];
        var cur = "";
        var closers = { ")": "(", "]": "[", "}": "{", ">": "<" };
        for (var i = 0; i < text.length; i++) {
            var ch = text[i];
            if (ch === "(" || ch === "[" || ch === "{" || ch === "<") {
                // A network tag (<lora:...>, <lyco:...>, <hypernet:...>) that
                // starts mid-segment acts like a comma before it too:
                // "prompt<lora:x:1>" is two tags, not one. Only cut at depth 0,
                // only when a real tag precedes it, and only for the
                // "<name:" shape so a bare "<" in prose is left alone.
                if (
                    ch === "<" &&
                    stack.length === 0 &&
                    cur.trim() !== "" &&
                    /^<[A-Za-z_][\w-]*:/.test(text.slice(i))
                ) {
                    parts.push(cur);
                    cur = "";
                }
                stack.push(ch);
                cur += ch;
            } else if (Object.prototype.hasOwnProperty.call(closers, ch)) {
                if (stack.length > 0 && stack[stack.length - 1] === closers[ch]) {
                    stack.pop();
                }
                cur += ch;
                // A closing ">" that returns to depth 0 ends a network tag
                // (<lora:...>, <embedding:...>, <hypernet:...>). Anything after
                // it on this segment — usually the trigger word, with no comma
                // inserted by LoRA pickers — is a separate token, so cut here
                // just like a comma. If a comma follows directly, let the comma
                // do the splitting instead, or we get an empty segment.
                if (ch === ">" && stack.length === 0 && i + 1 < text.length && text[i + 1] !== ",") {
                    parts.push(cur);
                    cur = "";
                }
            } else if (ch === "," && stack.length === 0) {
                parts.push(cur);
                cur = "";
            } else {
                cur += ch;
            }
        }
        parts.push(cur);
        // Post-pass: a standalone all-caps BREAK is always its own chip, even
        // with no commas around it — "a BREAK b", "a\nBREAK\nb" and "a,BREAK,b"
        // all split into [a, BREAK, b]. BREAKFAST or MYBREAK don't match.
        // Purely empty gap pieces are dropped; segments without any BREAK are
        // kept untouched (so "a,,b" still keeps its "·" chip).
        var result = [];
        var re = /\bBREAK\b/g;
        for (var p = 0; p < parts.length; p++) {
            var seg = parts[p];
            if (seg.trim() === "") {
                result.push(seg);
                continue;
            }
            var last = 0;
            var foundBreak = false;
            re.lastIndex = 0;
            var m;
            while ((m = re.exec(seg)) !== null) {
                foundBreak = true;
                if (m.index > last && seg.slice(last, m.index).trim() !== "") {
                    result.push(seg.slice(last, m.index));
                }
                // Keep the whitespace that led into BREAK attached to it, so a
                // line break like "a\nBREAK" survives the rejoin below.
                var ws = seg.slice(last, m.index).match(/\s+$/);
                result.push((ws ? ws[0] : "") + "BREAK");
                last = m.index + 5;
            }
            if (!foundBreak) {
                result.push(seg);
            } else if (last < seg.length && seg.slice(last).trim() !== "") {
                result.push(seg.slice(last));
            }
        }
        // Flag when a line break follows a token ("this token ends its line").
        // rebuildPrompt turns those back into ",\n" joins. The flags are
        // position-aligned, not attached to tokens: a reorder moves only the
        // parts, so every original line keeps its break no matter which tag
        // comes to rest on it.
        result.nl = [];
        for (var q = 0; q < result.length; q++) {
            result.nl.push(
                q + 1 < result.length
                    ? gapHasNewline(result[q], result[q + 1])
                    : false,
            );
        }
        return result;
    }

    function clampWeight(w) {
        return Math.max(0.01, w);
    }

    function formatWeight(w) {
        w = parseFloat(w.toPrecision(12));
        if (Number.isInteger(w)) return w + ".0";
        return String(w);
    }

    function precisionFor(mode) {
        var opts = window.opts || {};
        if (mode === "angle") {
            return typeof opts.keyedit_precision_extra === "number"
                ? opts.keyedit_precision_extra
                : 0.05;
        }
        return typeof opts.keyedit_precision_attention === "number"
            ? opts.keyedit_precision_attention
            : 0.1;
    }

    // Adjusts the weight of one prompt tag. Returns the new tag text, or null
    // when the tag carries no adjustable weight (e.g. [a:b:c] schedules).
    function adjustTagWeight(tag, dir) {
        var delta;
        if (tag.trim().toUpperCase() === "BREAK") return null;
        var m = tag.match(/^<(.+):([0-9]+(?:\.[0-9]+)?)>$/);
        if (m) {
            delta = precisionFor("angle");
            var loraWeight = clampWeight(parseFloat(m[2]) + delta * dir);
            return "<" + m[1] + ":" + formatWeight(loraWeight) + ">";
        }

        m = tag.match(/^([({])(.+):([0-9]+(?:\.[0-9]+)?)([)}])$/);
        if (m) {
            delta = precisionFor("paren");
            var parenWeight = clampWeight(parseFloat(m[3]) + delta * dir);
            if (parenWeight === 1 && m[1] === "(") {
                return m[2].trim();
            }
            return m[1] + m[2] + ":" + formatWeight(parenWeight) + m[4];
        }

        m = tag.match(/^\(([^()\[\]{}<>]*)\)$/);
        if (m) {
            delta = precisionFor("paren");
            var implicitWeight = clampWeight(1.1 + delta * dir);
            if (implicitWeight === 1) {
                return m[1].trim();
            }
            return "(" + m[1] + ":" + formatWeight(implicitWeight) + ")";
        }

        if (!/[()\[\]{}<>]/.test(tag)) {
            delta = precisionFor("paren");
            var bareWeight = clampWeight(1 + delta * dir);
            if (bareWeight === 1) {
                return tag;
            }
            return "(" + tag + ":" + formatWeight(bareWeight) + ")";
        }

        return null;
    }

    function chipFromEvent(e) {
        return e.target && typeof e.target.closest === "function"
            ? e.target.closest(".taggerator-chip")
            : null;
    }

    function clearHover(container) {
        var old = container.querySelector(".taggerator-chip.drag-over");
        if (old) old.classList.remove("drag-over");
    }

    // Strip weights and surrounding brackets so "(solo:1.2)", "solo" and
    // "<lora:x:0.8>" can be compared for duplicates. Empty text is null.
    function normalizeTagKey(part) {
        var s = part.trim().toLowerCase();
        if (s === "") return null;
        s = s.replace(/:\d+(?:\.\d+)?/g, "");
        s = s.replace(/^[({[<>]+|[)}\]>]+$/g, "");
        return s;
    }

    // How closely does a chip label match the search box? 0 = no match,
    // 1 = exact. Prefix and substring hits score highest, a scattered
    // subsequence ("1grl" -> "1girl") still counts as a weak match. The score
    // drives the green tint, so closer matches glow brighter.
    function matchScore(label, query) {
        var hay = label.toLowerCase();
        var q = query.toLowerCase();
        if (q === "") return 0;
        if (hay === q) return 1;
        if (hay.indexOf(q) === 0) {
            return 0.85 + 0.13 * (q.length / hay.length);
        }
        var idx = hay.indexOf(q);
        if (idx !== -1) {
            var density = q.length / hay.length;
            var earliness = 1 - idx / hay.length;
            return 0.55 + 0.25 * (0.6 * density + 0.4 * earliness);
        }
        var qi = 0;
        for (var i = 0; i < hay.length && qi < q.length; i++) {
            if (hay[i] === q[qi]) qi++;
        }
        if (qi === q.length) return 0.2 + 0.3 * (q.length / hay.length);
        return 0;
    }

    function isBreakSeparated(parts, keys, key) {
        var first = -1;
        var last = -1;
        for (var i = 0; i < keys.length; i++) {
            if (keys[i] === key) {
                if (first === -1) first = i;
                last = i;
            }
        }
        if (first === -1 || last === first) return false;
        for (var j = first + 1; j < last; j++) {
            if (parts[j].trim().toLowerCase() === "break") return true;
        }
        return false;
    }

    // A chip is "latched" when the prompt text actually binds to something the
    // WebUI will load: a network tag (<lora:...>, <lyco:...>, <hypernet:...>)
    // is latched by definition, and a bare word is latched when it matches the
    // name of a loaded textual-inversion embedding. The embedding list is
    // optional — if the API is off we simply never badge bare words.
    var NETWORK_TAG_RE = /^<\s*(lora|lyco|lycoris|hypernet|embedding)\s*:/i;
    var knownEmbeddings = null;
    var embeddingsRequested = false;

    function networkTagKind(label) {
        var m = NETWORK_TAG_RE.exec(label);
        return m ? m[1].toLowerCase() : null;
    }

    function embeddingName(label) {
        if (!knownEmbeddings) return null;
        var key = label.trim().toLowerCase();
        if (key === "") return null;
        if (knownEmbeddings.has(key)) return key;
        // Embeddings are often referenced by bare filename, without the
        // folder or the .pt/.safetensors extension.
        var base = key.split(/[\\/]/).pop().replace(/\.(pt|safetensors|bin|ckpt)$/i, "");
        if (base !== key && knownEmbeddings.has(base)) return base;
        return null;
    }

    function loadKnownEmbeddings() {
        if (embeddingsRequested) return;
        embeddingsRequested = true;
        if (typeof window.fetch !== "function") return;
        try {
            window
                .fetch("sdapi/v1/embeddings", { headers: { Accept: "application/json" } })
                .then(function (r) {
                    return r.ok ? r.json() : null;
                })
                .then(function (data) {
                    if (!data || !data.loaded) return;
                    var set = new Set();
                    Object.keys(data.loaded).forEach(function (n) {
                        var lower = n.toLowerCase();
                        set.add(lower);
                        // Also index the bare filename so a prompt that omits
                        // the folder or the .pt/.safetensors extension matches.
                        var base = lower
                            .split(/[\\/]/)
                            .pop()
                            .replace(/\.(pt|safetensors|bin|ckpt)$/i, "");
                        if (base !== "") set.add(base);
                    });
                    knownEmbeddings = set;
                    // Re-render so badges appear without waiting for a keystroke.
                    for (var i = 0; i < fields.length; i++) {
                        renderTags(fields[i].textarea, fields[i].container);
                    }
                })
                .catch(function () {});
        } catch (e) {}
    }

    function renderTags(textarea, container) {
        // An inline chip edit owns the DOM while it is open. A re-render here
        // (the 500ms poller catching Gradio echoing the textarea value, or a
        // debounced input event) would replaceChildren() the editor away
        // mid-typing, so skip until the edit finishes and re-renders itself.
        if (container._taggeratorEditing) return;
        var text = textarea.value;
        var parts = splitPromptTags(text);
        var meaningful = 0;
        for (var p = 0; p < parts.length; p++) {
            if (parts[p].trim() !== "") meaningful++;
        }
        // A prompt ending in a comma (e.g. "1girl, land,") is common style.
        // The empty trailing segment is not a tag — never render a chip for it.
        var lastIdx = parts.length - 1;
        if (lastIdx >= 0 && parts[lastIdx].trim() === "") {
            parts.length = lastIdx;
        }
        // replaceChildren() below detaches the search control and re-appends
        // it, which drops focus and the caret. Remember them so typing in the
        // search box survives the re-render it triggers.
        var searchInputEl = container._taggeratorSearchInput;
        var restoreSearch = !!(searchInputEl && document.activeElement === searchInputEl);
        var caretPos = restoreSearch ? searchInputEl.selectionStart : 0;
        container.replaceChildren();
        var searchEl = container._taggeratorSearch;
        // Show the row from the very first tag. Requiring two made a
        // single-tag prompt (common in negatives) look broken: nothing
        // appeared until a second tag was typed.
        if (text.trim() === "" || meaningful < 1) {
            container.classList.add("hidden");
            if (searchEl) searchEl.classList.add("hidden");
            return;
        }
        container.classList.remove("hidden");
        if (searchEl) searchEl.classList.remove("hidden");
        var query = (container._taggeratorQuery || "").trim();

        var shown = parts.slice(0, MAX_TAGS);
        var overflow = parts.length - shown.length;
        // Duplicate detection: same normalized tag more than once.
        var keys = [];
        var keyCount = {};
        for (var k = 0; k < shown.length; k++) {
            var keyk = normalizeTagKey(shown[k]);
            keys.push(keyk);
            if (keyk) keyCount[keyk] = (keyCount[keyk] || 0) + 1;
        }
        shown.forEach(function (part, i) {
            var chip = document.createElement("div");
            chip.className = "taggerator-chip";
            chip.draggable = true;
            chip.setAttribute("data-index", String(i));
            var label = part.trim();
            var key = keys[i];
            var isDup = !!(key && keyCount[key] > 1);
            if (isDup) {
                chip.classList.add("duplicate");
                if (isBreakSeparated(shown, keys, key)) {
                    chip.classList.add("dup-break");
                }
            }
            // Search tint: brighter green the closer the label matches. A chip
            // that misses entirely fades back so the hits stand out.
            if (query !== "") {
                var score = matchScore(label, query);
                if (score > 0) {
                    chip.classList.add("match");
                    chip.style.setProperty("--taggerator-match", score.toFixed(3));
                } else {
                    chip.classList.add("no-match");
                }
            }
            var kind = networkTagKind(label);
            var embed = kind ? null : embeddingName(label);
            var latchNote = kind
                ? "latched: " + kind + " network tag"
                : embed
                ? 'latched: textual inversion "' + embed + '"'
                : "";
            chip.title =
                label === ""
                    ? label
                    : label +
                      (isDup ? "  \u2014 duplicate" : "") +
                      (latchNote ? "  \u2014 " + latchNote : "") +
                      "  (double-click: edit, Alt+scroll: weight, Alt+click: delete)";
            if (label === "") {
                chip.textContent = "\u00b7";
                chip.classList.add("empty");
            } else if (label.length > MAX_TAG_LEN) {
                chip.textContent = label.slice(0, MAX_TAG_LEN) + "\u2026";
            } else {
                chip.textContent = label;
            }
            if (latchNote !== "") {
                chip.classList.add("latched");
                var badge = document.createElement("span");
                badge.className = "taggerator-latch";
                badge.textContent = "\u2713";
                badge.setAttribute("aria-hidden", "true");
                chip.appendChild(badge);
            }
            container.appendChild(chip);
        });
        if (overflow > 0) {
            var more = document.createElement("div");
            more.className = "taggerator-chip taggerator-more";
            more.draggable = false;
            more.textContent = "+" + overflow + " more";
            container.appendChild(more);
        }
        // The search control rides at the end of the chip row.
        if (searchEl) {
            container.appendChild(searchEl);
            if (restoreSearch && searchInputEl) {
                searchInputEl.focus();
                var pos = Math.min(caretPos, searchInputEl.value.length);
                searchInputEl.setSelectionRange(pos, pos);
            }
        }
    }

    // Rebuild the prompt text after an edit. Trailing commas are style, not
    // tags: the empty trailing segment is dropped and the comma is re-appended
    // so the user's formatting habit survives a reorder. Enter-separated lines
    // survive too: a token that ended its line is re-joined with ",\n" instead
    // of ", ". mutate(parts, nl) may return false to abort (nothing changed);
    // nl carries position-aligned newline flags and must be spliced in sync
    // only when the callback changes the part LIST length (delete).
    function rebuildPrompt(textarea, container, mutate) {
        var raw = textarea.value;
        var hasTrailingComma = /,\s*$/.test(raw);
        var tokens = splitPromptTags(raw);
        var nl = tokens.nl;
        var parts = tokens.map(function (p) {
            return p.trim();
        });
        while (parts.length && parts[parts.length - 1] === "") {
            parts.pop();
            nl.pop();
        }
        if (mutate(parts, nl) === false) return;
        var out = parts.length === 0 ? "" : parts[0];
        for (var i = 1; i < parts.length; i++) {
            out += (nl[i - 1] ? ",\n" : ", ") + parts[i];
        }
        // Deleting the last tag must leave an empty prompt, not a lone comma.
        textarea.value = hasTrailingComma && out !== "" ? out + "," : out;
        fireInput(textarea);
        renderTags(textarea, container);
        markSynced(textarea, textarea.value);
    }

    function commitReorder(textarea, container, from, to) {
        if (from === to) return;
        rebuildPrompt(textarea, container, function (parts) {
            var moved = parts.splice(from, 1)[0];
            var target = to - (from < to ? 1 : 0);
            parts.splice(target, 0, moved);
        });
    }

    function setup(boxId) {
        var app = getApp();
        var box = app.getElementById(boxId);
        if (!box) return false;
        var textarea = box.querySelector("label > textarea");
        if (!textarea) return false;
        if (textarea.dataset.taggerator === "1") return true;
        textarea.dataset.taggerator = "1";

        var label = box.querySelector("label");
        var container = document.createElement("div");
        container.className = "taggerator-tags hidden";
        container.setAttribute("data-taggerator-for", boxId);
        label.appendChild(container);

        // Search: a chip-sized control that sits in the chip row, so it reads
        // as part of the same strip instead of a full-width text box. It
        // filters nothing out — it tints chips green in proportion to how
        // closely they match. renderTags() re-appends it after rebuilding the
        // chips, which is why it lives on the container rather than the DOM.
        var search = document.createElement("div");
        search.className = "taggerator-search hidden";
        var searchLabel = document.createElement("span");
        searchLabel.className = "taggerator-search-label";
        searchLabel.textContent = "Search:";
        var searchInput = document.createElement("input");
        searchInput.type = "text";
        searchInput.className = "taggerator-search-input";
        searchInput.placeholder = "tag";
        searchInput.setAttribute("aria-label", "Search tags");
        search.appendChild(searchLabel);
        search.appendChild(searchInput);
        container._taggeratorSearch = search;
        container._taggeratorSearchInput = searchInput;
        container._taggeratorQuery = "";
        search.addEventListener("click", function () {
            searchInput.focus();
        });
        searchInput.addEventListener("input", function () {
            container._taggeratorQuery = searchInput.value;
            renderTags(textarea, container);
        });
        searchInput.addEventListener("keydown", function (e) {
            if (e.key === "Escape") {
                searchInput.value = "";
                container._taggeratorQuery = "";
                renderTags(textarea, container);
            }
            e.stopPropagation();
        });

        container.addEventListener("dragstart", function (e) {
            var chip = chipFromEvent(e);
            if (!chip) return;
            dragFrom = Number(chip.dataset.index);
            chip.classList.add("dragging");
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", String(dragFrom));
        });

        container.addEventListener("dragend", function () {
            dragFrom = null;
            clearHover(container);
            var d = container.querySelector(".taggerator-chip.dragging");
            if (d) d.classList.remove("dragging");
        });

        container.addEventListener("dragleave", function (e) {
            if (hoverChip && !container.contains(e.relatedTarget)) {
                hoverChip.classList.remove("drag-over");
                hoverChip = null;
            }
        });

        container.addEventListener("dragover", function (e) {
            if (dragFrom === null) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            var chip = chipFromEvent(e);
            if (chip === hoverChip) return;
            if (hoverChip) hoverChip.classList.remove("drag-over");
            hoverChip = chip;
            if (hoverChip) hoverChip.classList.add("drag-over");
        });

        container.addEventListener("drop", function (e) {
            if (dragFrom === null) return;
            e.preventDefault();
            var chip = chipFromEvent(e);
            var from = dragFrom;
            var to;
            if (chip) {
                to = Number(chip.dataset.index);
            } else {
                to = splitPromptTags(textarea.value).length;
            }
            dragFrom = null;
            clearHover(container);
            hoverChip = null;
            var d = container.querySelector(".taggerator-chip.dragging");
            if (d) d.classList.remove("dragging");
            commitReorder(textarea, container, from, to);
        });

        container.addEventListener("click", function (e) {
            var chip = chipFromEvent(e);
            if (!chip) return;
            if (e.altKey) {
                deleteChip(chip);
                return;
            }
            if (!e.shiftKey) return;
            var from = Number(chip.dataset.index);
            // The first chip has nowhere to move left to; without this guard
            // to = -1 and splice() inserts it second-to-last instead.
            if (from <= 0) return;
            commitReorder(textarea, container, from, from - 1);
        });

        container.addEventListener("dblclick", function (e) {
            var chip = chipFromEvent(e);
            if (!chip) return;
            if (chip.classList.contains("taggerator-more")) return;
            e.preventDefault();
            startEdit(chip);
        });

        // Double-click turns a chip into an inline text field. Enter or
        // clicking away commits, Escape reverts. The chip stops being
        // draggable while editing so text selection works normally.
        function startEdit(chip) {
            if (chip.dataset.editing === "1") return;
            if (dragFrom !== null) return;
            var idx = Number(chip.dataset.index);
            var original = splitPromptTags(textarea.value).map(function (p) {
                return p.trim();
            })[idx];
            if (original === undefined) return;
            chip.dataset.editing = "1";
            chip.draggable = false;
            chip.classList.add("editing");
            container._taggeratorEditing = true;
            chip.textContent = "";
            var input = document.createElement("input");
            input.type = "text";
            input.className = "taggerator-chip-edit";
            input.value = original;
            chip.appendChild(input);
            input.focus();
            input.select();
            var done = false;
            function finish(commit) {
                if (done) return;
                done = true;
                container._taggeratorEditing = false;
                var val = input.value.trim();
                if (commit && val !== "" && val !== original) {
                    rebuildPrompt(textarea, container, function (parts) {
                        if (parts[idx] === undefined) return false;
                        parts[idx] = val;
                    });
                    return;
                }
                renderTags(textarea, container);
            }
            input.addEventListener("keydown", function (ev) {
                ev.stopPropagation();
                if (ev.key === "Enter") {
                    ev.preventDefault();
                    finish(true);
                } else if (ev.key === "Escape") {
                    ev.preventDefault();
                    finish(false);
                }
            });
            input.addEventListener("blur", function () {
                finish(true);
            });
            input.addEventListener("click", function (ev) {
                ev.stopPropagation();
            });
            input.addEventListener("dblclick", function (ev) {
                ev.stopPropagation();
            });
        }

        function deleteChip(chip) {
            if (dragFrom !== null) return;
            var from = Number(chip.dataset.index);
            rebuildPrompt(textarea, container, function (parts, nl) {
                if (parts[from] === undefined) return false;
                parts.splice(from, 1);
                nl.splice(from, 1);
            });
        }

        function adjustChipWeight(chip, dir) {
            if (dragFrom !== null) return;
            var from = Number(chip.dataset.index);
            rebuildPrompt(textarea, container, function (parts) {
                var tag = parts[from];
                if (tag === undefined || tag === "") return false;
                var next = adjustTagWeight(tag, dir);
                if (next === null || next === tag) return false;
                parts[from] = next;
            });
        }

        container.addEventListener(
            "wheel",
            function (e) {
                if (!e.altKey) return;
                var chip = chipFromEvent(e);
                if (!chip) return;
                e.preventDefault();
                e.stopPropagation();
                adjustChipWeight(chip, e.deltaY < 0 ? 1 : -1);
            },
            { passive: false },
        );

        var timer = null;
        function renderNow() {
            if (dragFrom !== null) {
                timer = setTimeout(renderNow, 120);
                return;
            }
            renderTags(textarea, container);
            markSynced(textarea, textarea.value);
        }
        function scheduleRender() {
            if (dragFrom !== null) return;
            if (timer) clearTimeout(timer);
            timer = setTimeout(renderNow, DEBOUNCE_MS);
        }

        textarea.addEventListener("input", scheduleRender);
        textarea.addEventListener("change", scheduleRender);
        textarea.addEventListener("focus", function () {
            scheduleRender();
        });

        renderTags(textarea, container);
        markSynced(textarea, textarea.value);
        fields.push({ textarea: textarea, container: container, lastValue: textarea.value });
        return true;
    }

    function init() {
        PROMPT_IDS.forEach(function (id) {
            setup(id);
        });
        loadKnownEmbeddings();
    }

    function startObserving() {
        var app = getApp();
        var root = app && app.nodeType === 1 ? app : document.body;
        if (!root) return;
        var observer = new MutationObserver(function () {
            PROMPT_IDS.forEach(function (id) {
                var box = getApp().getElementById(id);
                if (box) setup(id);
            });
        });
        observer.observe(root, { childList: true, subtree: true });
    }

    if (typeof window.onUiLoaded === "function") {
        window.onUiLoaded(init);
    } else if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", startObserving);
    } else {
        startObserving();
    }

    setInterval(pollExternalChanges, 500);
})();
