"""The JavaScript rules the API keeps as its own (README.md, "Rules kept from JavaScript").

Stored hashes, search chunks and run reports were made with them, and so were the
answers callers already get. The expected values here are what Node.js gives for the
same input. A change that breaks one needs a plan for the data that depends on it.
"""

from __future__ import annotations

import math

import pytest

from api import memory, skills_routes
from api.collation import collation_key
from api.paths import js_trim, utf16_len
from api.request_body import parse_json
from api.run_report import js_json, js_order
from api.text_index import CHUNK_MAX, chunk_text, from_units, to_units
from api.uploads import UploadError, read_parts


@pytest.mark.parametrize(
    ("sent", "kept"),
    [
        ("12345678901234567890", "12345678901234567000"),
        ("9007199254740991", "9007199254740991"),
        ("9007199254740993", "9007199254740992"),
        ("-9007199254740993", "-9007199254740992"),
        ("123456789012345678901234", "1.2345678901234569e+23"),
        ("1.0", "1"),
        ("1E3", "1000"),
        ("-0", "0"),
        ("1e400", "null"),
    ],
)
def test_numbers_in_a_body_are_doubles(sent, kept):
    """JSON.stringify(JSON.parse(sent)): what a run's parameters are stored and shown as."""
    assert js_json(parse_json(sent)) == kept


def test_index_like_keys_come_first():
    given = {"b": 1, "10": 2, "2": 3, "a": 4, "01": 5, "4294967295": 6, "4294967294": 7}
    assert list(js_order(given)) == ["2", "10", "4294967294", "b", "a", "01", "4294967295"]


def test_trimming_takes_javascripts_white_space():
    """Not str.strip()'s: that keeps U+FEFF, and takes U+0085 and U+001F."""
    assert js_trim("\u00a0\ufeff a\u2003\u2028") == "a"
    for kept in ("\u0085x\u0085", "\u200bx", "\u001fx", "\u180ex"):
        assert js_trim(kept) == kept


def test_lengths_and_cuts_count_utf16_units():
    text = "ab" + "😀" * 3
    assert utf16_len(text) == len(to_units(text)) == 8
    assert from_units(to_units(text)) == text
    assert from_units(to_units(text)[:5]) == "ab😀\ufffd"  # a pair cut in two


def test_values_as_text():
    """String(value) and Number(value), for a name or a number sent as another type."""
    given = [None, True, 1.0, "x", [1, None, ["a"]], {}, 1e21]
    said = ["undefined", "true", "1", "x", "1,,a", "[object Object]", "1e+21"]
    assert [memory._js_string(v) for v in given] == said
    numbers = {"": 0, " 2 ": 2, "0x10": 16, "1e1": 10, "\ufeff3": 3, "Infinity": math.inf}
    for text, number in numbers.items():
        assert skills_routes.js_to_number(text) == number, text
    assert skills_routes.js_to_number([None]) == 0
    assert skills_routes.js_to_number([[4]]) == 4
    for refused in ("-0x1", "1_0", "1,2", [1, 2], {}, None):
        assert math.isnan(skills_routes.js_to_number(refused)), refused


# localeCompare's order: punctuation, digits, letters, with case and accents last.
IN_ORDER = [
    "_x", "10.md", "9.md", "a_b.md", "a-b.md", "a.md", "a/b", "ab", "b.md", "B.md",
    "e.md", "é.md", "scripts/x.py", "SKILL.md",
]  # fmt: skip


def test_file_lists_sort_as_localecompare_does():
    """A hub version's fingerprint is made over its files in this order (skills.py)."""
    assert sorted(sorted(IN_ORDER), key=collation_key) == IN_ORDER


def test_text_is_cut_into_the_chunks_already_indexed():
    paragraph = "word " * 100  # 500 characters
    assert chunk_text(f"  a\n\u00a0\nb\n\n{paragraph}") == [f"a\n\nb\n\n{paragraph}".strip()]
    # Paragraphs join up to about 1000 characters.
    assert [len(c) for c in chunk_text("\n\n".join([paragraph.strip()] * 3))] == [499 * 2 + 2, 499]
    # A long one is cut at a space, or in the middle of a word when there is none near.
    assert [len(c) for c in chunk_text("word " * 400)] == [1499, 499]
    assert [len(c) for c in chunk_text("x" * 3100)] == [CHUNK_MAX, CHUNK_MAX, 100]
    # Characters outside the BMP count twice.
    assert [len(c) for c in chunk_text("😀" * 1000)] == [CHUNK_MAX // 2, 250]


async def _read(*parts: bytes, before: bytes = b"", kind: str = "multipart/form-data; boundary=b"):
    async def body():
        yield before + b"".join(b"--b\r\n" + part + b"\r\n" for part in parts) + b"--b--\r\n"

    return await read_parts(kind, body(), 1024)


META = b'Content-Disposition: form-data; name="meta"\r\n\r\n{}'


@pytest.mark.anyio
async def test_which_parts_of_an_upload_are_files():
    got = await _read(
        META,
        b'content-disposition: FORM-DATA; NAME="a.txt"; filename="x"\r\n\r\nA',
        b'Content-Disposition: form-data; name="b.bin"\r\nContent-Type: application/octet-stream\r\n\r\nB',
        b"Content-Disposition: form-data; name=\"c.txt\"; filename*=utf-8''%C3%A9.txt\r\n\r\nC",
        # Neither is form data: skipped, not refused.
        b'Content-Disposition: attachment; name="d.txt"; filename="d"\r\n\r\nD',
        b"X-Nothing: 1\r\n\r\nE",
        before=b"a preamble is skipped\r\n",
    )
    assert got.meta == "{}"
    assert [(f["path"], f["bytes"]) for f in got.files] == [
        ("a.txt", b"A"),
        ("b.bin", b"B"),
        ("c.txt", b"C"),
    ]
    with pytest.raises(UploadError, match='"note" isn\'t a file'):
        await _read(META, b'Content-Disposition: form-data; name="note"\r\n\r\nhi')


@pytest.mark.anyio
async def test_how_an_uploads_names_and_text_are_read():
    got = await _read(
        # The part's own charset, and a name in UTF-8 with an escaped quote.
        b'Content-Disposition: form-data; name="meta"\r\nContent-Type: text/plain; charset=latin1\r\n\r\n"\xe9"',
        'Content-Disposition: form-data; name="é \\"1\\".md"; filename="f"\r\n\r\nx'.encode(),
        kind='Multipart/Form-Data; charset=utf-8; boundary="b"',
    )
    assert got.meta == '"é"'
    assert [f["path"] for f in got.files] == ['é "1".md']
    # A byte order mark is dropped from "meta" sent as a file.
    got = await _read(
        b'Content-Disposition: form-data; name="meta"; filename="m"\r\n\r\n\xef\xbb\xbf{}'
    )
    assert got.meta == "{}"
