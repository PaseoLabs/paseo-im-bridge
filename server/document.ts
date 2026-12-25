import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const maxBytes = 30 * 1024 * 1024;

// Node has no openat(2) API on macOS. Use the system interpreter in isolated mode,
// not PATH or a workspace script; ship the helper with the compiled bridge.
const reader = String.raw`
import io, os, re, stat, struct, sys, zipfile
from xml.parsers import expat


def require(ok):
    if not ok:
        raise ValueError()


def read_file(root, path, limit):
    parts = path.split('/')
    require(os.path.isabs(root) and os.path.normpath(root) != '/')
    require(0 < len(path) <= 4096 and len(parts) <= 128 and path.lower().endswith(('.docx','.xlsx','.pdf','.md','.txt','.log','.csv','.yaml','.yml','.json','.png','.jpg','.jpeg','.webp')))
    require(all(p and not p.startswith(('.', '~')) and not p.endswith((' ', '.')) for p in parts))
    require(not re.search(r'[\x00-\x1f\x7f\\:*?\[\]{}]', path))
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY
    parent = os.open(root.rstrip('/'), flags | os.O_DIRECTORY)
    root_stat = os.fstat(parent)
    chain = []
    for i, part in enumerate(parts):
        leaf = i == len(parts) - 1
        before = os.stat(part, dir_fd=parent, follow_symlinks=False)
        require(not (getattr(before, 'st_flags', 0) & getattr(stat, 'UF_HIDDEN', 0)))
        require((stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and 0 < before.st_size <= limit)
                if leaf else stat.S_ISDIR(before.st_mode))
        child = os.open(part, flags if leaf else flags | os.O_DIRECTORY, dir_fd=parent)
        opened = os.fstat(child)
        require(os.path.samestat(before, opened) and before.st_ctime_ns == opened.st_ctime_ns)
        if leaf:
            require(opened.st_nlink == 1 and 0 < opened.st_size <= limit)
        chain.append((parent, part, child, opened))
        parent = child
    with os.fdopen(child, 'rb', closefd=False) as f:
        data = f.read(opened.st_size + 1)
    require(len(data) == opened.st_size)
    # Pin every inode until the snapshot is complete. Reject replacements, moved
    # directories, relinks and writes during the read, not just leaf symlinks.
    now = os.stat(root.rstrip('/'), follow_symlinks=False)
    require(os.path.samestat(now, root_stat) and now.st_ctime_ns == root_stat.st_ctime_ns)
    for parent, part, child, opened in chain:
        now = os.stat(part, dir_fd=parent, follow_symlinks=False)
        require(os.path.samestat(now, opened) and now.st_ctime_ns == opened.st_ctime_ns)
        if stat.S_ISREG(opened.st_mode):
            require(now.st_nlink == 1 and now.st_size == opened.st_size and now.st_mtime_ns == opened.st_mtime_ns)
    return data


TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
MAIN = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'
OFFICE = {'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
          'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument'}
ACTIVE = re.compile(r'vba|macroenabled|macrosheet|activex', re.I)


def records(xml, ns, root, children):
    parser = expat.ParserCreate(namespace_separator=' ')
    parser.StartDoctypeDeclHandler = lambda *args: require(False)
    depth, result = [], []
    def start(name, attrs):
        if not depth:
            require(name == ns + ' ' + root)
        else:
            require(len(depth) == 1 and name in children and len(result) < 16384)
            result.append((name, attrs))
        depth.append(name)
    parser.StartElementHandler = start
    parser.EndElementHandler = lambda name: depth.pop()
    parser.Parse(xml, True)
    return result


def package(data, spreadsheet):
    main = 'xl/workbook.xml' if spreadsheet else 'word/document.xml'
    mime_type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml' if spreadsheet else MAIN
    # Bound the central directory *before* zipfile materializes its entries.
    require(data.startswith(b'PK\x03\x04'))
    end = data.rfind(b'PK\x05\x06', max(0, len(data) - 65557))
    require(end >= 0)
    # ZIP64 can override the bounded directory size below; it is not needed here.
    require(data[end-20:end-16] != b'PK\x06\x07')
    disk, cd_disk, here, count, cd_size, cd, comment = struct.unpack_from('<4H2IH', data, end + 4)
    require(disk == cd_disk == 0 and here == count and 0 < count <= 4096)
    require(cd + cd_size == end and cd_size <= 2 << 20 and end + 22 + comment == len(data))
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        require(len(entries) == count and sum(z.file_size for z in entries) <= 128 << 20)
        names, folded, metadata = set(), set(), {}
        meta_size = 0
        for z in entries:
            name = z.orig_filename
            parts = name.rstrip('/').split('/')
            require(name == z.filename and all(p not in ('', '.', '..') for p in parts))
            require(not re.search(r'[\x00-\x1f\x7f\\:%?#]', name) and '//' not in name)
            key = name.rstrip('/').casefold()
            require(key not in folded and not ACTIVE.search(name) and not key.endswith(('.docm', '.xlsm', '.pptm', '.dotm', '.xlam')))
            folded.add(key)
            if not z.is_dir():
                names.add(name)
            require(not (z.flag_bits & 1) and z.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED))
            # Opening validates the local filename/header. Only unpack bounded
            # package metadata; never resolve relationships or extract to disk.
            with archive.open(z) as member:
                if name == main:
                    require(z.file_size > 0 and z.compress_size > 0)
                if name == '[Content_Types].xml' or name.lower().endswith('.rels'):
                    meta_size += z.file_size
                    require(0 < z.file_size <= 1 << 20 and meta_size <= 4 << 20)
                    xml = member.read(z.file_size + 1)
                    require(len(xml) == z.file_size)
                    metadata[name] = xml
        require(main in names)

    defaults, overrides = {}, {}
    for tag, attrs in records(metadata.pop('[Content_Types].xml'), TYPES, 'Types', {TYPES+' Override', TYPES+' Default'}):
        mime = attrs['ContentType'].lower()
        require(not ACTIVE.search(mime))
        if tag == TYPES+' Override':
            part = attrs['PartName']
            require(part.startswith('/') and part[1:] in names and part[1:] not in overrides)
            overrides[part[1:]] = mime
        else:
            ext = attrs['Extension'].lower()
            require(ext and ext not in defaults)
            defaults[ext] = mime
    require(overrides.get(main) == mime_type)
    require(all(n in overrides or n.rsplit('.', 1)[-1].lower() in defaults for n in names - {'[Content_Types].xml'}))
    found_main = 0
    for name, xml in metadata.items():
        for _, attrs in records(xml, RELS, 'Relationships', {RELS+' Relationship'}):
            kind = attrs['Type']
            require(not ACTIVE.search(kind))
            if name == '_rels/.rels' and kind in OFFICE:
                require(attrs.get('TargetMode', 'Internal') == 'Internal' and attrs['Target'] in (main, '/' + main))
                found_main += 1
    require(found_main == 1)


try:
    data = read_file(sys.argv[1], sys.argv[2], int(sys.argv[3]))
    suffix = os.path.splitext(sys.argv[2])[1].lower()
    if suffix in ('.docx', '.xlsx'):
        package(data, suffix == '.xlsx')
    elif suffix == '.pdf':
        require(data.startswith(b'%PDF-') and b'%%EOF' in data[-1024:])
    elif suffix == '.png':
        require(data.startswith(b'\x89PNG\r\n\x1a\n'))
    elif suffix in ('.jpg', '.jpeg'):
        require(data.startswith(b'\xff\xd8\xff') and data.endswith(b'\xff\xd9'))
    elif suffix == '.webp':
        require(data.startswith(b'RIFF') and data[8:12] == b'WEBP')
    else:
        require(b'\0' not in data)
        data.decode('utf-8')
    sys.stdout.buffer.write(data)
except Exception:
    sys.exit(1)
`;

/** Read a bounded, inode-pinned Word package; never expose host paths or parser diagnostics. */
export async function readWordDocument(
  workspaceDirectory: string,
  relativePath: string,
): Promise<Buffer> {
  if (!relativePath.toLowerCase().endsWith(".docx"))
    throw new Error("Cannot read a valid .docx document from this workspace");
  try {
    return await readTaskFile(workspaceDirectory, relativePath);
  } catch {
    throw new Error("Cannot read a valid .docx document from this workspace");
  }
}

export async function readTaskFile(
  workspaceDirectory: string,
  relativePath: string,
): Promise<Buffer> {
  try {
    const { stdout } = await run(
      "/usr/bin/python3",
      ["-I", "-S", "-c", reader, workspaceDirectory, relativePath, String(maxBytes)],
      { cwd: "/", env: {}, encoding: "buffer", maxBuffer: maxBytes, timeout: 30_000 },
    );
    return stdout;
  } catch {
    throw new Error("Cannot read a valid task file from this workspace");
  }
}
