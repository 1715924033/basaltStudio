"""生成 Basalt Studio 图标:圆角方块 + ECG 脉冲线(与品牌 logo 一致)。

输出:src-tauri/icons/icon.png (1024) + icon.ico (16-256)
用法:python scripts/make_icons.py
"""

import os
from PIL import Image, ImageDraw

S = 1024
OUT_DIR = os.path.join(os.path.dirname(__file__), '..', 'src-tauri', 'icons')

BG = (14, 17, 22, 255)        # #0e1116
BORDER = (38, 45, 55, 255)    # #262d37
C1 = (76, 141, 255, 255)     # #4c8dff
C2 = (103, 232, 249, 255)    # #67e8f9

# 1024 坐标系下的脉冲折线点(与 App.tsx 内嵌 SVG 同形)
PTS = [(110, 600), (295, 600), (375, 430), (465, 745), (565, 305), (665, 600), (914, 600)]
WIDTH = 52


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(4))


def draw_pulse(img, pts, w):
    """在 img 上画脉冲线;pts 为已缩放的坐标,w 为笔画宽度。"""
    d = ImageDraw.Draw(img, 'RGBA')
    w = max(2, int(w))

    # 沿线段画,颜色按进度 C1 -> C2 渐变
    segs = list(zip(pts, pts[1:]))
    total = sum(
        ((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2) ** 0.5 for a, b in segs
    ) or 1.0
    acc = 0.0
    for a, b in segs:
        L = ((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2) ** 0.5
        t = (acc + L / 2) / total
        col = lerp(C1, C2, t)
        d.line([a, b], fill=col, width=w, joint='curve')
        acc += L

    # 折点圆形加粗(让拐角更圆润饱满)
    for p in pts:
        r = w // 2
        d.ellipse([p[0] - r, p[1] - r, p[0] + r, p[1] + r], fill=C1)


def render(size):
    """直接在一块 size×size 的画布上绘制(各档笔画厚度视觉一致)。"""
    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    radius = max(2, round(size * 0.176))
    border = max(1, round(size * 0.008))
    d.rounded_rectangle(
        [border // 2, border // 2, size - border // 2, size - border // 2],
        radius=radius, fill=BG, outline=BORDER, width=border,
    )
    k = size / 1024
    pts = [(x * k, y * k) for x, y in PTS]
    draw_pulse(img, pts, size * 0.055)
    return img


def main():
    os.makedirs(OUT_DIR, exist_ok=True)

    big = render(S)
    png_path = os.path.join(OUT_DIR, 'icon.png')
    big.save(png_path)
    print('wrote', png_path, os.path.getsize(png_path), 'bytes')

    sizes = [16, 24, 32, 48, 64, 128, 256]
    frames = [(s, render(s)) for s in sizes]

    # 手工拼 ICO(PNG 帧,Vista+ 通用;PIL 的 append_images 不可靠)
    import struct
    import io

    header = struct.pack('<HHH', 0, 1, len(frames))
    entries = b''
    blobs = b''
    offset = 6 + 16 * len(frames)
    for s, img in frames:
        buf = io.BytesIO()
        img.save(buf, format='PNG')
        data = buf.getvalue()
        w = 0 if s >= 256 else s  # 0 表示 256
        entries += struct.pack('<BBBBHHII', w, w, 0, 0, 1, 32, len(data), offset)
        blobs += data
        offset += len(data)

    ico_path = os.path.join(OUT_DIR, 'icon.ico')
    with open(ico_path, 'wb') as f:
        f.write(header + entries + blobs)
    print('wrote', ico_path, os.path.getsize(ico_path), 'bytes')


if __name__ == '__main__':
    main()