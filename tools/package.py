"""从运行时文件构建 Edge 可加载目录和 ZIP，不包含测试、文档与工作区文件。"""
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = json.loads((ROOT / 'manifest.json').read_text(encoding='utf-8'))
NAME = 'bili-op-ed-skipper-' + MANIFEST['version']


def main():
    files = {
        'manifest.json', MANIFEST['background']['service_worker'],
        '_locales/' + MANIFEST['default_locale'] + '/messages.json',
        MANIFEST['action']['default_popup'], 'popup/popup.js', 'lib/marks.js', 'lib/mark-store.js', 'popup/popup.css', 'lib/bili-api.js', 'lib/preview.js', 'lib/ending.js', 'lib/fingerprint-store.js',
        *MANIFEST['icons'].values(), *MANIFEST['action']['default_icon'].values(),
        *(path for script in MANIFEST['content_scripts'] for path in script['js']),
    }
    folder = ROOT / '_pkg' / NAME
    package = folder.parent / (NAME + '.zip')
    if not folder.resolve().is_relative_to(ROOT) or not package.resolve().is_relative_to(ROOT):
        raise ValueError('打包路径必须在仓库内')
    for path in files:
        if not (ROOT / path).resolve().is_relative_to(ROOT) or not (ROOT / path).is_file():
            raise ValueError(f'清单文件缺失或路径无效 {path}')
        if not (folder / path).resolve().is_relative_to(folder.resolve()):
            raise ValueError(f'输出路径无效 {path}')
    folder.mkdir(parents=True, exist_ok=True)
    with ZipFile(package, 'w', compression=ZIP_DEFLATED, compresslevel=9) as archive:
        for path in sorted(files):
            archive.write(ROOT / path, path)
    with ZipFile(package) as archive:
        if archive.testzip() is not None or set(archive.namelist()) != files:
            raise ValueError('压缩包校验失败')
        archive.extractall(folder)
    if {p.relative_to(folder).as_posix() for p in folder.rglob('*') if p.is_file()} != files:
        raise ValueError('解压目录存在旧文件，请检查后重新构建')
    if not all((ROOT / path).read_bytes() == (folder / path).read_bytes() for path in files):
        raise ValueError('解压文件内容校验失败')
    print(f'{len(files)} files, {package.stat().st_size} bytes')
    print(folder)
    print(package)


if __name__ == '__main__':
    main()
