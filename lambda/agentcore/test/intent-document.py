"""Run with the worker's locked Python dependencies, without a provider or storage."""

import io
from pathlib import Path
import subprocess
import sys
import unittest
import zipfile

from openpyxl import Workbook

HELPER = Path(__file__).resolve().parents[1] / "mcp" / "intent-document.py"


def pdf():
    content = b"BT /F1 12 Tf 30 100 Td (Quarterly report) Tj ET"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] "
        b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(content), content),
    ]
    data = b"%PDF-1.4\n"
    offsets = b"0000000000 65535 f \n"
    for number, obj in enumerate(objects, 1):
        offsets += b"%010d 00000 n \n" % len(data)
        data += b"%d 0 obj\n%s\nendobj\n" % (number, obj)
    return data + b"xref\n0 6\n" + offsets + (
        b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % len(data)
    )


def docx(text="Résumé", extra=None):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "[Content_Types].xml",
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
        )
        archive.writestr(
            "word/document.xml",
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            f"<w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>",
        )
        if extra:
            archive.writestr(*extra)
    return stream.getvalue()


def xlsx():
    stream = io.BytesIO()
    book = Workbook()
    book.active.append(["Colour", "Total"])
    book.active.append(["Green", 42])
    book.save(stream)
    return stream.getvalue()


class TestDocument(unittest.TestCase):
    def convert(self, kind, data):
        return subprocess.run(
            [sys.executable, "-I", "-B", HELPER, kind],
            input=data,
            cwd="/",
            env={"OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"},
            capture_output=True,
            timeout=15,
        )

    def test_text(self):
        for kind, data, expected in [
            ("pdf", pdf(), ["Quarterly report"]),
            ("docx", docx(), ["Résumé"]),
            ("xlsx", xlsx(), ["Colour", "Green", "42"]),
        ]:
            with self.subTest(kind=kind):
                result = self.convert(kind, data)
                self.assertEqual(result.returncode, 0, result.stderr)
                for value in expected:
                    self.assertIn(value, result.stdout.decode())

    def test_refused(self):
        for kind, data in [
            ("pdf", b"%PDF-1.7 broken"),
            ("html", b"<h1>hello</h1>"),
            ("docx", xlsx()),
            ("docx", docx(extra=("../file", "invalid"))),
            ("docx", docx(extra=("word/vbaProject.bin", "invalid"))),
            ("docx", docx(extra=("word/extra.xml", "<!DOCTYPE a><a/>"))),
            ("docx", docx(extra=("media", b"x" * (32 * 1024 * 1024)))),
            ("docx", docx("x" * (1024 * 1024 + 1))),
        ]:
            with self.subTest(kind=kind, size=len(data)):
                result = self.convert(kind, data)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b"")
                self.assertNotIn(b"Traceback", result.stderr)


if __name__ == "__main__":
    unittest.main()
