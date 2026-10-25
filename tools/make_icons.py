# tools/make_icons.py — 生成扩展图标（粉色圆角方块 + 跳过符号）
from PIL import Image, ImageDraw

S = 512
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))

# 对角渐变背景
grad = Image.new("RGB", (S, S))
px = grad.load()
for y in range(S):
    for x in range(S):
        t = (x + y) / (2.0 * S)
        px[x, y] = (
            int(251 + (226 - 251) * t),
            int(114 + (78 - 114) * t),
            int(153 + (122 - 153) * t),
        )

mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.235), fill=255)
img = Image.composite(grad.convert("RGBA"), img, mask)

# 白色「跳至下一段」符号
glyph = Image.new("RGBA", (S, S), (0, 0, 0, 0))
gd = ImageDraw.Draw(glyph)
gd.polygon([(182, 146), (182, 366), (352, 256)], fill=(255, 255, 255, 255))
gd.rounded_rectangle([368, 146, 416, 366], radius=18, fill=(255, 255, 255, 255))

# 轻微内阴影感：符号用 96% 不透明
glyph.putalpha(glyph.getchannel("A").point(lambda v: int(v * 0.96)))
img = Image.alpha_composite(img, glyph)

for size in (16, 32, 48, 128):
    img.resize((size, size), Image.LANCZOS).save(f"icons/icon{size}.png")

# 商店/说明用大图
img.resize((256, 256), Image.LANCZOS).save("icons/icon256.png")
print("icons ok")
