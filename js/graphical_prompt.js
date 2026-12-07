import { app } from "/scripts/app.js";

const NODE_NAME = "Graphical Prompt";
const WIDGET_NAME = "prompt";

// 優先度順:
// 1. <!--...--> / /*...*/ (複数行可、未閉じは末尾まで)
// 2. #... / //... (行末まで)
// 3. KNOWN_TAG_PATTERN / </(?:if|[\w-]+(?::[\w-]+)?)> (複数行可)
// 4. ${...} (変数定義・変数参照、複数行可)
const HIGHLIGHT_REGEX =
    /<!--[\s\S]*?(?:-->|$)|\/\*[\s\S]*?(?:\*\/|$)|#[^\r\n]*|\/\/[^\r\n]*|<(?:if\b|[\w-]+:)[^>]*>|<\/(?:if|[\w-]+(?::[\w-]+)?)>|\$\{[\s\S]*?\}/g;

const OPEN_TO_CLOSE = {
    "<": ">",
    "{": "}",
    "(": ")",
    "[": "]",
};

const CLOSE_TO_OPEN = {
    ">": "<",
    "}": "{",
    ")": "(",
    "]": "[",
};

const STYLE_ELEMENT_ID = "gadget-graphical-prompt-highlight-style";

function ensureHighlightStyles() {
    if (document.getElementById(STYLE_ELEMENT_ID)) return;

    const style = document.createElement("style");
    style.id = STYLE_ELEMENT_ID;
    style.textContent = `
        .gadget-highlight-wrapper {
            position: relative;
            width: 100%;
            height: 100%;
            min-width: 0;
            min-height: 0;
            flex: 1 1 auto;
            box-sizing: border-box;
            overflow: hidden;
            background-color: var(--comfy-input-bg, rgb(34, 34, 34));
        }
        .gadget-highlight-layer {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            margin: 0;
            box-sizing: border-box;
            pointer-events: none;
            user-select: none;
            overflow: hidden;
            white-space: pre-wrap;
            word-wrap: break-word;
            overflow-wrap: break-word;
            color: var(--input-text, rgb(221, 221, 221));
            -webkit-font-smoothing: subpixel-antialiased;
            z-index: 0;
        }
        .gadget-highlight-wrapper > textarea.comfy-multiline-input,
        .gadget-highlight-wrapper > textarea {
            position: relative;
            z-index: 1;
            display: block;
            width: 100% !important;
            height: 100% !important;
            min-width: 0 !important;
            min-height: 0 !important;
            max-width: none !important;
            max-height: none !important;
            margin: 0 !important;
            box-sizing: border-box !important;
            -webkit-font-smoothing: subpixel-antialiased;
        }
        .gadget-highlight-wrapper > textarea.gadget-masked {
            background: transparent !important;
            color: transparent !important;
        }
        .gadget-hl-comment {
            color: var(--gadget-hl-comment, rgb(134, 158, 142)) !important;
        }
        .gadget-hl-tag {
            color: var(--gadget-hl-tag, rgb(110, 185, 255)) !important;
        }
        .gadget-hl-var {
            color: var(--gadget-hl-var, rgb(229, 192, 123)) !important;
        }
        .gadget-hl-bracket-range {
            background-color: var(--gadget-hl-bracket-range, rgba(255, 255, 255, 0.08));
            border-radius: 2px;
        }
    `;
    document.head.appendChild(style);
}

function parseRgb(colorStr) {
    const match = colorStr?.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
    if (!match) return null;
    return {
        r: Number(match[1]),
        g: Number(match[2]),
        b: Number(match[3]),
    };
}

function getRelativeLuminance({ r, g, b }) {
    const toLinear = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function resolveTokenColors(originalColor, originalBg) {
    const bgRgb = parseRgb(originalBg);
    const fgRgb = parseRgb(originalColor);

    // 背景輝度（0〜1）。取得できない場合は文字色から推測
    let isDark = true;
    if (bgRgb) {
        isDark = getRelativeLuminance(bgRgb) < 0.35;
    } else if (fgRgb) {
        isDark = getRelativeLuminance(fgRgb) > 0.5;
    }

    if (isDark) {
        return {
            comment: "rgb(134, 158, 142)", // 落ち着いたくすみグリーン（控えめ）
            tag: "rgb(110, 185, 255)",     // 暗背景で視認しやすい明るめの青〜水色
            variable: "rgb(229, 192, 123)", // 暗背景で映える暖色系ゴールド/アンバー
            bracketRange: "rgba(255, 255, 255, 0.08)",
        };
    }

    return {
        comment: "rgb(100, 116, 139)", // 明背景で落ち着いたスレートグレー
        tag: "rgb(29, 78, 216)",       // 明背景でコントラストが高い濃い青
        variable: "rgb(161, 98, 7)",     // 明背景で読みやすい濃いアンバー
        bracketRange: "rgba(15, 23, 42, 0.07)",
    };
}

function escapeHtml(text) {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function classifyMatch(matchedText) {
    if (
        matchedText.startsWith("<!--") ||
        matchedText.startsWith("/*") ||
        matchedText.startsWith("#") ||
        matchedText.startsWith("//")
    ) {
        return "gadget-hl-comment";
    }
    if (matchedText.startsWith("${")) {
        return "gadget-hl-var";
    }
    return "gadget-hl-tag";
}

function findMatchingBracketPair(text, caretPos) {
    if (!text || typeof caretPos !== "number" || caretPos < 0 || caretPos >= text.length) {
        return null;
    }

    const ch = text[caretPos];

    if (OPEN_TO_CLOSE[ch]) {
        const closeCh = OPEN_TO_CLOSE[ch];
        let depth = 0;
        for (let i = caretPos + 1; i < text.length; i++) {
            const cur = text[i];
            if (cur === ch) {
                depth++;
            } else if (cur === closeCh) {
                if (depth === 0) {
                    return { startIdx: caretPos, endIdx: i };
                }
                depth--;
            }
        }
        return null;
    }

    if (CLOSE_TO_OPEN[ch]) {
        const openCh = CLOSE_TO_OPEN[ch];
        let depth = 0;
        for (let i = caretPos - 1; i >= 0; i--) {
            const cur = text[i];
            if (cur === ch) {
                depth++;
            } else if (cur === openCh) {
                if (depth === 0) {
                    return { startIdx: i, endIdx: caretPos };
                }
                depth--;
            }
        }
        return null;
    }

    return null;
}

function renderSliceWithRange(sliceText, sliceStart, tokenClass, bracketRange) {
    if (!sliceText) return "";

    const sliceEnd = sliceStart + sliceText.length;

    const wrapSegment = (html, inRange) => {
        const classes = [];
        if (tokenClass) classes.push(tokenClass);
        if (inRange) classes.push("gadget-hl-bracket-range");
        if (classes.length === 0) return html;
        return `<span class="${classes.join(" ")}">${html}</span>`;
    };

    if (
        !bracketRange ||
        bracketRange.startIdx === null ||
        bracketRange.endIdx === null
    ) {
        return wrapSegment(escapeHtml(sliceText), false);
    }

    // 範囲 [rangeStart, rangeEnd] (inclusive) を半開区間 [segStart, segEnd) に変換
    const rangeStart = Math.max(sliceStart, bracketRange.startIdx);
    const rangeEnd = Math.min(sliceEnd, bracketRange.endIdx + 1);

    if (rangeStart >= rangeEnd) {
        return wrapSegment(escapeHtml(sliceText), false);
    }

    let out = "";
    if (rangeStart > sliceStart) {
        out += wrapSegment(escapeHtml(sliceText.slice(0, rangeStart - sliceStart)), false);
    }
    out += wrapSegment(
        escapeHtml(sliceText.slice(rangeStart - sliceStart, rangeEnd - sliceStart)),
        true,
    );
    if (rangeEnd < sliceEnd) {
        out += wrapSegment(escapeHtml(sliceText.slice(rangeEnd - sliceStart)), false);
    }

    return out;
}

function buildHighlightedHtml(rawText, caretPos) {
    const text = rawText ?? "";
    HIGHLIGHT_REGEX.lastIndex = 0;

    const bracketRange = findMatchingBracketPair(text, caretPos);

    let result = "";
    let lastIndex = 0;
    let match;

    while ((match = HIGHLIGHT_REGEX.exec(text)) !== null) {
        const start = match.index;
        const matchedStr = match[0];

        if (start > lastIndex) {
            result += renderSliceWithRange(
                text.slice(lastIndex, start),
                lastIndex,
                null,
                bracketRange,
            );
        }

        const cls = classifyMatch(matchedStr);
        result += renderSliceWithRange(matchedStr, start, cls, bracketRange);

        lastIndex = start + matchedStr.length;

        if (matchedStr.length === 0) {
            HIGHLIGHT_REGEX.lastIndex += 1;
        }
    }

    if (lastIndex < text.length) {
        result += renderSliceWithRange(text.slice(lastIndex), lastIndex, null, bracketRange);
    }

    if (text.endsWith("\n")) {
        result += "\n";
    }

    return result;
}

function getSelectedLineBlockBounds(value, selStart, selEnd) {
    const blockStart = value.lastIndexOf("\n", Math.max(0, selStart - 1)) + 1;
    const effectiveEnd =
        selEnd > selStart && value[selEnd - 1] === "\n" ? selEnd - 1 : selEnd;
    const nextNewline = value.indexOf("\n", effectiveEnd);
    const blockEnd = nextNewline === -1 ? value.length : nextNewline;
    return { blockStart, blockEnd };
}

function toggleLineHashComment(textarea) {
    if (!textarea) return;

    const value = textarea.value ?? "";
    const selStart = textarea.selectionStart ?? 0;
    const selEnd = textarea.selectionEnd ?? selStart;

    const { blockStart, blockEnd } = getSelectedLineBlockBounds(value, selStart, selEnd);
    const blockText = value.slice(blockStart, blockEnd);
    const lines = blockText.split("\n");

    const allStartWithHash = lines.every((line) => line.startsWith("#"));
    const updatedLines = lines.map((line) =>
        allStartWithHash ? line.slice(1) : `#${line}`,
    );
    const newBlockText = updatedLines.join("\n");

    textarea.focus();
    textarea.setRangeText(newBlockText, blockStart, blockEnd, "preserve");

    if (selStart === selEnd) {
        const delta = allStartWithHash ? -1 : 1;
        const nextPos = Math.max(blockStart, selStart + delta);
        textarea.setSelectionRange(nextPos, nextPos);
    } else {
        textarea.setSelectionRange(blockStart, blockStart + newBlockText.length);
    }

    textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function indentSelectedLinesWithSpace(textarea, unindent = false) {
    if (!textarea) return false;

    const value = textarea.value ?? "";
    const selStart = textarea.selectionStart ?? 0;
    const selEnd = textarea.selectionEnd ?? selStart;

    if (selStart === selEnd) {
        return false;
    }

    const { blockStart, blockEnd } = getSelectedLineBlockBounds(value, selStart, selEnd);
    const blockText = value.slice(blockStart, blockEnd);
    const lines = blockText.split("\n");

    const updatedLines = lines.map((line) => {
        if (unindent) {
            return line.startsWith(" ") ? line.slice(1) : line;
        }
        return ` ${line}`;
    });
    const newBlockText = updatedLines.join("\n");

    textarea.focus();
    textarea.setRangeText(newBlockText, blockStart, blockEnd, "preserve");
    textarea.setSelectionRange(blockStart, blockStart + newBlockText.length);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
}

function isOpaqueColor(value) {
    return Boolean(value && value !== "rgba(0, 0, 0, 0)" && value !== "transparent");
}

function measureOriginalTextareaColors(textarea) {
    const wasMasked = textarea.classList.contains("gadget-masked");
    if (wasMasked) {
        textarea.classList.remove("gadget-masked");
    }

    const cs = getComputedStyle(textarea);
    const color = cs.color;
    const backgroundColor = cs.backgroundColor;

    if (wasMasked) {
        textarea.classList.add("gadget-masked");
    }

    return { color, backgroundColor };
}

function syncTypography(textarea, layer, wrapper) {
    const { color: originalColor, backgroundColor: originalBg } =
        measureOriginalTextareaColors(textarea);

    const cs = getComputedStyle(textarea);
    const propsToCopy = [
        "fontFamily",
        "fontSize",
        "fontWeight",
        "fontStyle",
        "letterSpacing",
        "wordSpacing",
        "lineHeight",
        "lineBreak",
        "whiteSpace",
        "wordBreak",
        "overflowWrap",
        "wordWrap",
        "paddingTop",
        "paddingRight",
        "paddingBottom",
        "paddingLeft",
        "borderTopWidth",
        "borderRightWidth",
        "borderBottomWidth",
        "borderLeftWidth",
        "textAlign",
        "tabSize",
    ];

    for (const prop of propsToCopy) {
        if (cs[prop]) {
            layer.style[prop] = cs[prop];
        }
    }

    // 縦スクロールバー表示時に textarea の折り返し幅が縮む分を layer の右余白に反映
    const scrollbarWidth = Math.max(0, textarea.offsetWidth - textarea.clientWidth);
    const basePaddingRight = parseFloat(cs.paddingRight) || 0;
    layer.style.paddingRight = `${basePaddingRight + scrollbarWidth}px`;

    if (isOpaqueColor(originalColor)) {
        layer.style.color = originalColor;
        textarea.style.caretColor = originalColor;
    } else {
        layer.style.removeProperty("color");
        textarea.style.removeProperty("caret-color");
    }

    if (wrapper) {
        if (isOpaqueColor(originalBg)) {
            wrapper.style.backgroundColor = originalBg;
        } else {
            wrapper.style.removeProperty("background-color");
        }
        const { comment, tag, variable, bracketRange } = resolveTokenColors(
            originalColor,
            originalBg,
        );
        wrapper.style.setProperty("--gadget-hl-comment", comment);
        wrapper.style.setProperty("--gadget-hl-tag", tag);
        wrapper.style.setProperty("--gadget-hl-var", variable);
        wrapper.style.setProperty("--gadget-hl-bracket-range", bracketRange);
    }
}

function syncScroll(textarea, layer) {
    layer.scrollTop = textarea.scrollTop;
    layer.scrollLeft = textarea.scrollLeft;
}

function mountHighlighterWhenReady(textarea, registerCleanup) {
    if (!textarea || textarea.dataset.gadgetHighlightAttached === "true") {
        return false;
    }

    const parent = textarea.parentElement;
    if (!parent) {
        return false;
    }

    textarea.dataset.gadgetHighlightAttached = "true";
    ensureHighlightStyles();

    const wrapper = document.createElement("div");
    wrapper.className = "gadget-highlight-wrapper";

    const layer = document.createElement("div");
    layer.className = "gadget-highlight-layer";

    parent.insertBefore(wrapper, textarea);
    wrapper.appendChild(layer);
    wrapper.appendChild(textarea);
    textarea.classList.add("gadget-masked");

    let rafId = null;
    let lastCaretPos = null;

    const update = () => {
        const caretPos = document.activeElement === textarea ? textarea.selectionStart : null;
        lastCaretPos = caretPos;
        syncTypography(textarea, layer, wrapper);
        layer.innerHTML = buildHighlightedHtml(textarea.value, caretPos);
        syncScroll(textarea, layer);
    };

    const scheduleUpdate = () => {
        if (rafId !== null) return;
        rafId = requestAnimationFrame(() => {
            rafId = null;
            update();
        });
    };

    const scheduleCaretUpdate = () => {
        const caretPos = document.activeElement === textarea ? textarea.selectionStart : null;
        if (caretPos === lastCaretPos) return;
        scheduleUpdate();
    };

    const onKeyDown = (e) => {
        if (e.isComposing) return;

        if (
            e.ctrlKey &&
            !e.metaKey &&
            !e.altKey &&
            (e.key === "/" || e.code === "Slash")
        ) {
            e.preventDefault();
            e.stopPropagation();
            toggleLineHashComment(textarea);
            update();
            return;
        }

        if (
            !e.ctrlKey &&
            !e.metaKey &&
            !e.altKey &&
            (e.key === "Tab" || e.code === "Tab") &&
            textarea.selectionStart !== textarea.selectionEnd
        ) {
            const handled = indentSelectedLinesWithSpace(textarea, e.shiftKey);
            if (handled) {
                e.preventDefault();
                e.stopPropagation();
                update();
            }
        }
    };

    const onScroll = () => syncScroll(textarea, layer);
    const onSelectionChange = () => {
        if (document.activeElement === textarea) {
            scheduleCaretUpdate();
        }
    };

    textarea.addEventListener("keydown", onKeyDown);
    textarea.addEventListener("input", update);
    textarea.addEventListener("change", update);
    textarea.addEventListener("click", scheduleCaretUpdate);
    textarea.addEventListener("keyup", scheduleCaretUpdate);
    textarea.addEventListener("select", scheduleCaretUpdate);
    textarea.addEventListener("focus", scheduleUpdate);
    textarea.addEventListener("blur", scheduleUpdate);
    textarea.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("selectionchange", onSelectionChange);

    let resizeObserver = null;
    if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(scheduleUpdate);
        resizeObserver.observe(wrapper);
        resizeObserver.observe(textarea);
    }

    const themeObserver = new MutationObserver(scheduleUpdate);
    themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "style", "data-theme"],
    });
    if (document.body) {
        themeObserver.observe(document.body, {
            attributes: true,
            attributeFilter: ["class", "style", "data-theme"],
        });
    }

    registerCleanup?.(() => {
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
        textarea.removeEventListener("keydown", onKeyDown);
        textarea.removeEventListener("input", update);
        textarea.removeEventListener("change", update);
        textarea.removeEventListener("click", scheduleCaretUpdate);
        textarea.removeEventListener("keyup", scheduleCaretUpdate);
        textarea.removeEventListener("select", scheduleCaretUpdate);
        textarea.removeEventListener("focus", scheduleUpdate);
        textarea.removeEventListener("blur", scheduleUpdate);
        textarea.removeEventListener("scroll", onScroll);
        document.removeEventListener("selectionchange", onSelectionChange);
        resizeObserver?.disconnect();
        themeObserver.disconnect();
    });

    scheduleUpdate();
    return true;
}

function isUnattachedTextarea(el) {
    return el?.tagName === "TEXTAREA" && el.dataset.gadgetHighlightAttached !== "true";
}

function findMultilineTextarea(node, widget) {
    const containers = [
        widget?.element,
        node?.htmlWidgets?.[WIDGET_NAME],
        node?.htmlWidgets?.[WIDGET_NAME]?.element,
    ].filter(Boolean);

    if (isUnattachedTextarea(widget?.inputEl)) {
        return widget.inputEl;
    }

    for (const container of containers) {
        const preferred = container.querySelector?.("textarea.comfy-multiline-input");
        if (isUnattachedTextarea(preferred)) {
            return preferred;
        }
        const fallback = container.querySelector?.("textarea");
        if (isUnattachedTextarea(fallback)) {
            return fallback;
        }
    }

    return null;
}

function setupGraphicalPromptNode(node) {
    const widget = node.widgets?.find((w) => w.name === WIDGET_NAME);
    const cleanups = [];
    const registerCleanup = (fn) => cleanups.push(fn);

    let mountObserver = null;
    let fallbackTimer = null;
    let disposed = false;

    const cleanupAll = () => {
        disposed = true;
        mountObserver?.disconnect();
        mountObserver = null;
        if (fallbackTimer !== null) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
        }
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            fn?.();
        }
    };

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function (...args) {
        cleanupAll();
        return prevOnRemoved?.apply(this, args);
    };

    const tryAttach = () => {
        if (disposed) return true;
        const textarea = findMultilineTextarea(node, widget);
        if (!textarea) return false;
        return mountHighlighterWhenReady(textarea, registerCleanup);
    };

    if (tryAttach()) return;

    const observeRoot = widget?.element || node?.htmlWidgets?.[WIDGET_NAME] || document.body;
    mountObserver = new MutationObserver(() => {
        if (tryAttach()) {
            mountObserver?.disconnect();
            mountObserver = null;
        }
    });
    mountObserver.observe(observeRoot, { childList: true, subtree: true });

    fallbackTimer = setTimeout(() => {
        tryAttach();
        mountObserver?.disconnect();
        mountObserver = null;
    }, 5000);
}

app.registerExtension({
    name: "Gadget.Graphical",
    async nodeCreated(node) {
        const comfyClass = node.comfyClass || node.constructor?.comfyClass;
        if (comfyClass === NODE_NAME) {
            setupGraphicalPromptNode(node);
        }
    },
});
