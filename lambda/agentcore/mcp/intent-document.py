"""One bounded document in, UTF-8 Markdown out. No paths or general URI dispatch."""

import io
import os
import resource
import sys
import zipfile

MIB = 1024 * 1024
LIBRARIES = tuple(os.path.realpath(p + "/lib") + "/" for p in (sys.prefix, sys.base_prefix))


def limit_resources():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CPU, (10, 10))
    if sys.platform == "linux":
        memory = 1536 * MIB
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))


def restrict_io(event, args):
    # Allow lazy imports and package data, never a workspace or linked file.
    if event == "open":
        path, _, flags = args
        if (
            not isinstance(path, str)
            or flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC)
            or not os.path.realpath(path).startswith(LIBRARIES)
        ):
            raise PermissionError()
    if event.startswith(("socket.", "subprocess.", "os.exec", "os.spawn", "os.fork", "os.system")):
        raise PermissionError()


def check_office(stream, kind):
    from defusedxml.ElementTree import iterparse

    main = {"docx": "word/document.xml", "xlsx": "xl/workbook.xml"}[kind]
    with zipfile.ZipFile(stream) as archive:
        entries = archive.infolist()
        if len(entries) > 1024 or sum(item.file_size for item in entries) > 32 * MIB:
            raise ValueError()
        names = set()
        for item in entries:
            name = item.filename
            if (
                name in names
                or name.startswith("/")
                or "\\" in name
                or ".." in name.split("/")
                or item.flag_bits & 1
                or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                or name.lower().endswith("vbaproject.bin")
            ):
                raise ValueError()
            names.add(name)
            if name.lower().endswith((".xml", ".rels")):
                with archive.open(item) as part:
                    for _, element in iterparse(part, forbid_dtd=True):
                        element.clear()
        if not {main, "[Content_Types].xml"} <= names:
            raise ValueError()
    stream.seek(0)


def extract():
    limit_resources()
    from markitdown import StreamInfo
    from markitdown.converters import DocxConverter, PdfConverter, XlsxConverter

    sys.addaudithook(restrict_io)
    kind = sys.argv[1]
    converter = {"pdf": PdfConverter, "docx": DocxConverter, "xlsx": XlsxConverter}[kind]
    data = sys.stdin.buffer.read(5 * MIB + 1)
    if not data or len(data) > 5 * MIB:
        raise ValueError()
    stream = io.BytesIO(data)
    if kind == "pdf":
        if not data.startswith(b"%PDF-"):
            raise ValueError()
    else:
        check_office(stream, kind)
    result = converter().convert(stream, StreamInfo(extension="." + kind))
    output = result.markdown.strip().encode("utf-8")
    if not output or b"\0" in output or len(output) > MIB:
        raise ValueError()
    sys.stdout.buffer.write(output)


if __name__ == "__main__":
    try:
        extract()
    except Exception:
        # Exceptions from parsers can contain document content or local paths.
        sys.exit(1)
