"""One fixed operation per process. stdin is JSON followed by length-delimited bytes.
No user paths, module names, expressions, URLs, commands or Python source are accepted.
"""
import io
import json
import math
import os
import re
import resource
import sys
from decimal import Decimal, getcontext

MIB = 1024 ** 2


def require(ok, code):
    if not ok:
        raise SystemExit(code)


def as_amount(value):
    # Small numeric XLSX cells may arrive as floats with an exponent. Preserve
    # their decimal value while keeping the stricter syntax for text cells.
    text = format(Decimal(str(value)), "f") if isinstance(value, float) else str(value).strip()
    require(re.fullmatch(r"[+-]?[0-9]{1,20}(?:\.[0-9]{1,12})?", text), 22)
    return Decimal(text)


def cell(number):
    # Do not silently drop significant digits at the JSON or Excel boundary.
    if len(number.as_tuple().digits) > 15 or abs(number) >= 10**15:
        return format(number, "f")
    return float(number)


def aggregate(job):
    import pandas as pd
    getcontext().prec = 48
    keys, sums, unique = job["groupBy"], job["sum"], job["uniqueBy"]
    frames, cells = [], 0
    for table in job["tables"]:
        rows = table["rows"]
        require(rows and rows[0] and all(isinstance(c, str) and c.strip() for c in rows[0]), 21)
        columns = rows[0]
        require(len(columns) == len(set(columns)) and (not frames or set(columns) == set(frames[0].columns)), 21)
        cells += len(rows) * len(columns)
        require(cells <= 500_000 and all(len(r) <= len(columns) for r in rows), 23)
        frames.append(pd.DataFrame(rows[1:], columns=columns, dtype=object))
    data = pd.concat(frames, ignore_index=True)
    require(set(keys + sums + unique) <= set(data.columns) and not set(keys) & set(sums), 21)
    before = len(data)
    if unique:
        require(all(str(v).strip() and not pd.isna(v) for col in unique for v in data[col]), 24)
        data = data.drop_duplicates(subset=unique, keep="first").copy()
    tables = []
    output_cells = 0
    if job["details"]:
        output_cells = (len(data) + 1) * len(data.columns)
        require(output_cells <= 250_000, 23)
        rows = data.where(data.notna(), None).values.tolist()
        tables.append({"name": "明细", "rows": [list(data.columns), *rows]})
    if keys or sums:
        require("记录数" not in keys + sums and len(data), 21)
        for key in keys:
            require(all(not pd.isna(v) and str(v).strip() for v in data[key]), 24)
        for key in sums:
            data[key] = data[key].map(as_amount)
        result = [[*keys, "记录数", *sums]]
        if keys:
            groups = data.groupby(keys, sort=False, dropna=False)
            require(output_cells + (groups.ngroups + 1) * len(result[0]) <= 250_000, 23)
            # Reduce columns once, rather than materializing a DataFrame per group.
            counts = groups.size()
            amounts = groups[sums].sum().values.tolist() if sums else [[]] * len(counts)
            for (key, count), values in zip(counts.items(), amounts, strict=True):
                labels = key if isinstance(key, tuple) else (key,)
                result.append([*labels, int(count), *map(cell, values)])
        else:
            result.append([len(data), *(cell(sum(data[c], Decimal(0))) for c in sums)])
        tables.append({"name": "汇总", "rows": result})
    require(tables, 21)
    summary = f"读取 {before} 行，去重移除 {before - len(data)} 行，保留 {len(data)} 行。"
    if sums:
        summary += "合计 " + "，".join(f"{c}={sum(data[c], Decimal(0)):f}" for c in sums) + "。"
    return json.dumps({"summary": summary, "tables": tables}, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def workbook(job):
    import xlsxwriter
    output = io.BytesIO()
    with xlsxwriter.Workbook(output, {"in_memory": True, "strings_to_urls": False, "strings_to_formulas": False}) as book:
        heading = book.add_format({"bg_color": "#164766", "font_color": "white", "bold": True, "valign": "vcenter"})
        body = [book.add_format({"bg_color": color, "valign": "vcenter", "text_wrap": True})
                for color in ("#EFF6FA", "#FFFFFF")]
        decimals = job["chart"].get("decimals")
        number_format = "#,##0" + ("." + "0" * decimals if decimals else "")
        decimal_styles = [book.add_format({"bg_color": color, "valign": "vcenter", "num_format": number_format})
                          for color in ("#EFF6FA", "#FFFFFF")]
        for table in job["tables"]:
            sheet = book.add_worksheet(table["name"])
            rows = table["rows"]
            widths = [14] * len(rows[0])
            for i, row in enumerate(rows):
                style = body[i % 2] if i else heading
                for j, value in enumerate(row):
                    if isinstance(value, str):
                        widths[j] = max(widths[j], min(52, len(value.encode()) + 3))
                        require(sheet.write_string(i, j, value, style) == 0, 23)
                    elif value is None:
                        sheet.write_blank(i, j, None, style)
                    else:
                        amount = decimals is not None and rows[0][j] == job["chart"]["value"] and i
                        sheet.write_number(i, j, value, decimal_styles[i % 2] if amount else style)
            sheet.freeze_panes(1, 0)
            sheet.set_row(0, 24)
            for j, width in enumerate(widths):
                sheet.set_column(j, j, width)
            spec = job["chart"]
            if table["name"] == spec["sheet"]:
                chart = book.add_chart({"type": spec["type"]})
                def ref(col):
                    j = rows[0].index(col)
                    return [table["name"], 1, j, len(rows) - 1, j]
                chart.add_series({"name": spec["value"], "categories": ref(spec["label"]),
                                  "values": ref(spec["value"]), "fill": {"color": "#087F80"},
                                  "line": {"color": "#087F80", "width": 2}})
                chart.set_title({"name": spec["title"]})
                chart.set_legend({"none": True})
                chart.set_y_axis({"name": spec["value"], "major_gridlines": {"visible": True}})
                sheet.insert_chart(1, len(widths) + 1, chart, {"x_scale": 1.35, "y_scale": 1.35})
    return output.getvalue()


def image_bytes(img, fmt="PNG", **options):
    output = io.BytesIO()
    img.save(output, fmt, **options)
    return output.getvalue()


def plot(job):
    from PIL import Image, ImageDraw, ImageFont
    def font(size):
        return ImageFont.truetype("/System/Library/Fonts/STHeiti Light.ttc", size, index=1)
    img = Image.new("RGB", (1280, 720), "white")
    draw = ImageDraw.Draw(img)
    ink, muted, teal = "#153D52", "#476278", "#007F7D"
    spec, points = job["chart"], job["points"]
    def text(x, y, value, size, width, color=ink, anchor="mm"):
        face = font(size)
        while size > 15 and draw.textlength(value, font=face) > width:
            size -= 1
            face = font(size)
        require(draw.textlength(value, font=face) <= width, 25)
        draw.text((x, y), value, fill=color, font=face, anchor=anchor)
    text(54, 62, spec["title"], 38, 1170, anchor="lm")
    text(54, 117, spec["value"] + "   /   " + spec["label"], 23, 1170, muted, "lm")
    vals = [v for _, v in points]
    low, high = min(0, min(vals)), max(0, max(vals))
    if high == low:
        high = 1
    scale = 10 ** math.floor(math.log10((high - low) / 6))
    tick = next(mult * scale for mult in (1, 2, 2.5, 5, 10) if mult * scale * 6 >= high - low)
    first, last = math.floor(low / tick), math.ceil(high / tick)
    low, high = first * tick, last * tick
    x0, x1, top, bottom = 178, 1230, 192, 592
    step = (x1 - x0) / len(vals)
    def axis(v):
        return bottom - (v - low) * (bottom - top) / (high - low)
    # Use one scale across the axis, including when ticks cross one million.
    tick_format = ".2e" if tick < 0.0001 or max(abs(low), high) >= 1e10 else ",.10g"
    for i in range(first, last + 1):
        v = tick * i
        y = axis(v)
        draw.line((x0, y, x1, y), "#DDE9ED", 2)
        text(x0 - 15, y, format(v, tick_format) if v else "0", 21, 150, muted, "rm")
    draw.line((x0, axis(0), x1, axis(0)), "#829DAC", 2)
    coords = []
    for i, (label, v) in enumerate(points):
        x, y = x0 + (i + 0.5) * step, axis(v)
        coords.append((x, y))
        if spec["type"] == "column" and v:
            w = min(40, 0.32 * step)
            draw.rectangle((x-w, min(y, axis(0)), x+w, max(y, axis(0))), teal if v > 0 else "#BF5E30")
        amount = f"{v:,}" if v != int(v) else f"{int(v):,}"
        if spec["type"] == "column" and len(vals) <= 12 and len(amount) * 12 < step:
            text(x, y + (19 if v < 0 else -19), amount, 21, step - 4)
        if i % max(1, math.ceil(len(vals)/12)) == 0:
            text(x, 650, label, 20, min(x - 20, 1260 - x, step * math.ceil(len(vals)/12) - 5), muted)
    if spec["type"] == "line":
        draw.line(coords, teal, 5)
        for x, y in coords:
            draw.ellipse((x-6, y-6, x+6, y+6), teal)
    return image_bytes(img)


def pdf_page(doc, page, side):
    require(1 <= page <= len(doc), 26)
    current = doc[page - 1]
    width, height = current.get_size()
    require(min(width, height) > 0 and max(width, height) / min(width, height) <= 40, 26)
    bitmap = current.render(scale=side / max(width, height))
    try:
        return bitmap.to_pil().convert("RGB").copy()
    finally:
        bitmap.close()
        current.close()


def media(job, blobs):
    from PIL import Image, ImageOps
    from pypdfium2 import PdfDocument
    Image.MAX_IMAGE_PIXELS = 25_000_000
    if job["op"] == "preview":
        doc = PdfDocument(blobs[0])
        numbers = [1] if len(doc) == 1 else [1, len(doc)]
        pages = [pdf_page(doc, n, 640) for n in numbers]
        height = max(p.height for p in pages)
        output = Image.new("RGB", (sum(p.width for p in pages) + 8 * (len(pages) - 1), height), "#DAE4ED")
        x = 0
        for page in pages:
            output.paste(page, (x, (height - page.height)//2))
            x += page.width + 8
        return str(len(doc)).encode() + b"\n" + image_bytes(output, "JPEG", quality=78)
    pages = []
    for item in job["pages"]:
        data = blobs[item["source"]]
        if item["kind"] == "pdf":
            doc = PdfDocument(data)
            img = pdf_page(doc, item["page"], 2000)
            doc.close()
        else:
            require(item["page"] == 1, 26)
            with Image.open(io.BytesIO(data), formats=["PNG", "JPEG", "WEBP", "GIF"]) as raw:
                require(raw.width * raw.height <= Image.MAX_IMAGE_PIXELS, 26)
                ImageOps.exif_transpose(raw, in_place=True)
                # Strip metadata, including the original EXIF and location.
                img = raw.convert("RGBA" if "A" in raw.getbands() or "transparency" in raw.info else "RGB")
                img.info.clear()
        if job["op"] == "image":
            if "crop" in job:
                x, y, width, height = job["crop"]
                require(x + width <= img.width and y + height <= img.height, 26)
                img = img.crop((x, y, x+width, y+height))
            img.thumbnail((job["maxSide"], job["maxSide"]), Image.Resampling.LANCZOS)
            if job["rotate"]:
                img = img.rotate(-job["rotate"], expand=True)
            return image_bytes(img)
        img.thumbnail((1800, 1800), Image.Resampling.LANCZOS)
        if img.mode == "RGBA":
            paper = Image.new("RGB", img.size, "white")
            paper.paste(img, mask=img.getchannel("A"))
            img = paper
        pages.append(img)
    return image_bytes(pages[0], "PDF", save_all=True, append_images=pages[1:], resolution=150, quality=92)


def run():
    os.umask(0o077)
    for limit, size in ((resource.RLIMIT_CPU, 12), (resource.RLIMIT_CORE, 0),
                        (resource.RLIMIT_NOFILE, 128), (resource.RLIMIT_FSIZE, 0)):
        resource.setrlimit(limit, (min(size, resource.getrlimit(limit)[0]), resource.getrlimit(limit)[1]))
    payload = json.loads(sys.stdin.buffer.readline(17 * MIB))
    job = payload["job"]
    blobs = [sys.stdin.buffer.read(n) for n in payload["sizes"]]
    if job["op"] == "aggregate":
        result = aggregate(job)
    elif job["op"] == "workbook":
        result = workbook(job)
    elif job["op"] == "plot":
        result = plot(job)
    elif job["op"] in ("image", "pdf", "preview"):
        result = media(job, blobs)
    else:
        raise SystemExit(20)
    require(0 < len(result) <= 16 * MIB, 23)
    sys.stdout.buffer.write(result)


if __name__ == "__main__":
    try:
        run()
    except ImportError:
        raise SystemExit(27)
    except Exception:
        # Never print diagnostics or a traceback containing attachment data.
        raise SystemExit(20)
