import assert from "node:assert/strict";
import test from "node:test";
import { formatSelection } from "./utils/composeFormat.ts";

function toggleTwice(text, start, end, format, expected) {
  const result = formatSelection(text, start, end, format);
  assert.deepEqual(result, expected);
  assert.deepEqual(formatSelection(result.text, result.start, result.end, format), { text, start, end });
}

test("emphasis keeps UTF-16 selection offsets and leaves outside spacing intact", () => {
  toggleTwice("🚀继续做", 2, 4, "bold", { text: "🚀**继续**做", start: 4, end: 6 });
  assert.deepEqual(formatSelection("A word B", 1, 7, "italic"), { text: "A *word* B", start: 3, end: 7 });
  toggleTwice("**word**", 2, 6, "italic", { text: "***word***", start: 3, end: 7 });
});

test("empty selections leave the cursor inside the new markers", () => {
  for (const [format, marker] of [["bold", "**"], ["italic", "*"], ["code", "`"]]) {
    toggleTwice("ab", 1, 1, format, {
      text: "a" + marker + marker + "b", start: 1 + marker.length, end: 1 + marker.length,
    });
  }
});

test("code spans use delimiters longer than embedded backticks", () => {
  toggleTwice("call(x)", 0, 7, "code", { text: "`call(x)`", start: 1, end: 8 });
  toggleTwice("`x``", 0, 4, "code", { text: "``` `x`` ```", start: 4, end: 8 });
});

test("list toggles act on touched lines, retain indentation and skip the following line", () => {
  toggleTwice("a\n  b\nc", 0, 6, "list", { text: "- a\n  - b\nc", start: 2, end: 10 });
  toggleTwice("abc", 1, 1, "list", { text: "- abc", start: 3, end: 3 });
  toggleTwice("a\n", 2, 2, "list", { text: "a\n- ", start: 4, end: 4 });
  assert.deepEqual(formatSelection("* a\nb", 0, 5, "list"), { text: "* a\n- b", start: 0, end: 7 });
  assert.deepEqual(formatSelection("* a\n+ b", 0, 7, "list"), { text: "a\nb", start: 0, end: 3 });
});
