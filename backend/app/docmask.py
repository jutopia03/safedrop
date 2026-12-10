"""마스킹 사본을 원본과 같은 형식(DOCX·HWPX)으로 만든다.

받는 사람이 .txt가 아니라 원래 문서 형식(표·문단 구조 유지)으로 받아 바로 업무에 쓸 수 있게 하기 위함.
방식: 가려야 할 원문 조각(entity.text)을 문단 단위로 찾아 가린 값으로 바꾼다.
- 한 문단 안에서 글자 서식이 여러 조각(run)으로 나뉘어 있으면 바뀐 문단은 첫 조각의 서식으로 합쳐진다.
- 만든 뒤 다시 읽어서 가려야 할 조각이 하나라도 남아 있으면 None을 돌려준다 → 호출 쪽이 .txt 사본으로 대체(fail-closed).
"""
import io
import zipfile

from lxml import etree

from .extract import extract_text
from .mask import mask_value

HP = "http://www.hancom.co.kr/hwpml/2011/paragraph"
# 1x1 흰색 PNG
_BLANK_PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
    "1f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c40000000049454e44ae426082")


def replacements(entities: list, categories: list[str]) -> list[tuple[str, str]]:
    """(원문 조각, 가린 값) 목록. 긴 조각(문장 단위 민감정보)부터 바꿔야 안쪽 번호가 먼저 바뀌어 문장을 못 찾는 일이 없다."""
    pairs = {(e.text, mask_value(e.type, e.text)) for e in entities if e.category in categories and e.text.strip()}
    return sorted(pairs, key=lambda p: -len(p[0]))


def _apply(text: str, reps: list[tuple[str, str]]) -> str:
    for old, new in reps:
        text = text.replace(old, new)
    return text


# ---------------- DOCX ----------------
def _docx_paragraphs(doc):
    def from_container(c):
        for p in c.paragraphs:
            yield p
        for t in c.tables:
            for row in t.rows:
                for cell in row.cells:
                    yield from from_container(cell)
    yield from from_container(doc)
    for s in doc.sections:
        for part in (s.header, s.footer):
            yield from from_container(part)


def _mask_docx(data: bytes, reps) -> bytes:
    from docx import Document
    doc = Document(io.BytesIO(data))
    seen = set()                      # 요소 자체를 담아 둔다(참조를 쥐고 있어야 같은 문단을 같은 객체로 비교 가능)
    for p in _docx_paragraphs(doc):
        if p._p in seen:              # 병합된 표 칸은 같은 문단이 여러 번 나온다
            continue
        seen.add(p._p)
        runs = p.runs
        if not runs:
            continue
        full = "".join(r.text for r in runs)
        new = _apply(full, reps)
        if new != full:
            runs[0].text = new
            for r in runs[1:]:
                r.text = ""
    out = io.BytesIO()
    doc.save(out)
    return out.getvalue()


# ---------------- HWPX ----------------
def _mask_hwpx_xml(xml: bytes, reps) -> bytes:
    root = etree.fromstring(xml)
    for p in root.iter(f"{{{HP}}}p"):
        ts = p.findall(f"{{{HP}}}run/{{{HP}}}t")       # 이 문단에 직접 속한 글자만 (표 안 문단은 따로 처리됨)
        if not ts:
            continue
        full = "".join("".join(t.itertext()) for t in ts)
        new = _apply(full, reps)
        if new == full:
            continue
        for i, t in enumerate(ts):
            for child in list(t):
                t.remove(child)
            t.text = new if i == 0 else ""
        for ls in p.findall(f"{{{HP}}}linesegarray"):   # 줄 배치 캐시는 지워 한글이 바뀐 글자로 다시 배치하게 함
            p.remove(ls)
    return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)


def _mask_hwpx(data: bytes, reps, masked_plain: str) -> bytes:
    src = zipfile.ZipFile(io.BytesIO(data))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as dst:
        for info in src.infolist():            # 순서·압축 방식 유지 (mimetype은 맨 앞·무압축이어야 함)
            body = src.read(info.filename)
            name = info.filename
            if name.startswith("Contents/section") and name.endswith(".xml"):
                body = _mask_hwpx_xml(body, reps)
            elif name == "Preview/PrvText.txt":      # 미리보기 글자에도 원문이 그대로 들어 있다 → 가린 글자로 교체
                enc = "utf-16-le" if b"\x00" in body[:200] else "utf-8"
                body = masked_plain[:1024].encode(enc)
            elif name.startswith("Preview/") and name.lower().endswith((".png", ".jpg", ".jpeg", ".bmp", ".gif")):
                body = _BLANK_PNG                     # 미리보기 그림에도 원문이 보이므로 빈 그림으로 교체
            dst.writestr(info, body)
    return out.getvalue()


def mask_document(filename: str, data: bytes, entities: list, categories: list[str], masked_plain: str):
    """원본 형식의 마스킹 사본 bytes, 만들 수 없거나 검증에 실패하면 None."""
    ext = filename.lower().rsplit(".", 1)[-1] if "." in filename else ""
    reps = replacements(entities, categories)
    try:
        if ext == "docx":
            out = _mask_docx(data, reps)
        elif ext == "hwpx":
            out = _mask_hwpx(data, reps, masked_plain)
        else:
            return None
        check = extract_text(filename, out)
    except Exception:
        return None
    if not check.readable or any(old in check.text for old, _ in reps):
        return None                       # 하나라도 남으면 원본 형식 포기 → .txt 사본 (fail-closed)
    return out
