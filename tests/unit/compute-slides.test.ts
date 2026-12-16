import assert from "node:assert/strict";
import { posix as path } from "node:path";
import test from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { SaxesParser } from "saxes";
import { renderSlides } from "../../src/compute/slides.js";

function inspectSlides(data: Buffer) {
  const archive = unzipSync(data);
  const presentation = strFromU8(archive["ppt/presentation.xml"]!);
  const size = /<p:sldSz cx="(\d+)" cy="(\d+)"/u.exec(presentation)!;
  const count = [...presentation.matchAll(/<p:sldId /gu)].length;
  for (const [name, bytes] of Object.entries(archive)) {
    if (!/\.(?:xml|rels)$/u.test(name)) continue;
    const parser = new SaxesParser({ xmlns: false });
    parser.on("opentag", ({ name: tag, attributes }) => {
      if (tag !== "Relationship") return;
      assert.notEqual(attributes.TargetMode, "External");
      const target = path.join(path.dirname(path.dirname(name)), attributes.Target!);
      assert.ok(archive[target], "missing relationship target: " + target);
    });
    parser.write(strFromU8(bytes)).close();
  }
  return Array.from({ length: count }, (_, index) => {
    const xml = strFromU8(archive["ppt/slides/slide" + (index + 1) + ".xml"]!);
    const boxes = [];
    for (const match of xml.matchAll(/<a:off x="(-?\d+)" y="(-?\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/gu)) {
      const x = Number(match[1]), y = Number(match[2]), right = x + Number(match[3]), bottom = y + Number(match[4]);
      assert.ok(x >= 0 && y >= 0 && right <= Number(size[1]) && bottom <= Number(size[2]));
      for (const previous of boxes) {
        assert.ok(right <= previous.x || x >= previous.right || bottom <= previous.y || y >= previous.bottom);
      }
      boxes.push({ x, y, right, bottom });
    }
    assert.ok(boxes.length >= 3);
    return xml;
  });
}

test("presentation has complete slide relationships and native bullets, and treats all content as plain text", async () => {
  const pages = inspectSlides(await renderSlides("# 进度汇报\n# 本周安排\n已完成。\n- 评审 & 讨论\n- <p:pic/>\n"
    + "# 下周安排\nhttps://example.invalid\nfile:///never-open"));
  assert.equal(pages.length, 3);
  assert.match(pages[0]!, /进度汇报/u);
  assert.match(pages[1]!, /评审 &amp; 讨论/u);
  assert.equal([...pages[1]!.matchAll(/<a:buChar /gu)].length, 2);
  assert.match(pages[1]!, /&lt;p:pic\/&gt;/u);
  assert.match(pages[2]!, /file:\/\/\/never-open/u);
  assert.doesNotMatch(pages.join(""), /<p:pic|<a:hlink|<p:oleObj/u);
});

test("continuation pages preserve the whole paragraph and keep text boxes within slide bounds", async () => {
  const title = "长".repeat(48);
  const pages = inspectSlides(await renderSlides("# " + title + "\n- " + "甲".repeat(777) + "\n最后一行"));
  assert.equal(pages.length, 4);
  for (const page of pages) assert.equal([...page.matchAll(/长/gu)].length, 48);
  assert.equal([...pages.join("").matchAll(/甲/gu)].length, 777);
  assert.match(pages.at(-1)!, /最后一行/u);
});

test("invalid and oversized slide input fails before writing any output", async () => {
  for (const text of ["", "缺少标题", "# ", "# " + "字".repeat(49), "# 非法\u0000", "# 标题\n".repeat(33),
    "# 标题\n" + "条目\n".repeat(257), "# 标题\n" + "大".repeat(32_768)]) {
    await assert.rejects(renderSlides(text), /演示文稿/u);
  }
});
