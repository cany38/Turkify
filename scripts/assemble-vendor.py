"""Copy only downloaded dependencies and generate a portable integrity manifest."""
import hashlib
import json
from pathlib import Path
import shutil
import sys

source = Path(sys.argv[1])
destination = Path(sys.argv[2])
targets = sys.argv[3:]
vendor = destination / 'vendor'
vendor.mkdir(parents=True, exist_ok=True)
for target in [*targets, 'npm']:
    shutil.copytree(source / 'vendor' / target, vendor / target, dirs_exist_ok=True)
shutil.copytree(source / 'app/src/fonts', destination / 'app/src/fonts', dirs_exist_ok=True)
# The same names verify_vendor ignores: a stray .DS_Store must not enter the
# manifest, or the verifier reports it as a missing bundled file.
IGNORED_NAMES = {'.DS_Store', '.directory', 'desktop.ini', 'Thumbs.db'}
manifest = {}
for file in sorted(vendor.rglob('*')):
    if (
        file.is_file()
        and file.name != 'SHA256.json'
        and file.name not in IGNORED_NAMES
        and not file.name.startswith('._')
    ):
        with file.open('rb') as stream:
            manifest[file.relative_to(vendor).as_posix()] = hashlib.file_digest(stream, 'sha256').hexdigest()
(vendor / 'SHA256.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
print('Bundled files:', len(manifest))
