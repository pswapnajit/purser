"""raw/*.webm + vo/n*.wav + marks.json -> purser-demo.mp4 (voice placed at each scene mark, captions burned in)."""
import glob, json, os, re, subprocess, textwrap
from PIL import Image, ImageDraw, ImageFont

lines = json.load(open('lines.json'))
dur = json.load(open('vo/durations.json'))
m = json.load(open('marks.json'))
marks, end = m['marks'], m['end']
trim = max(0, marks[0] - 0.6)
total = end - trim
raw_total = total
src = glob.glob('raw/*.webm')[0]
font = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial Bold.ttf', 30)
starts = [t - trim + 0.25 for t in marks]
# Cut long silent waits (a slow live run) down to about three seconds.
cuts = []
for i in range(1, len(starts)):
    gap_from, gap_to = starts[i - 1] + dur[i - 1], starts[i]
    if gap_to - gap_from > 6.5:
        cuts.append((gap_from + 4.0, gap_to - 1.5))
def shift(t): return t - sum(b - a for a, b in cuts if b <= t)
starts = [shift(t) for t in starts]
total -= sum(b - a for a, b in cuts)

cues = []
for i, (_, text) in enumerate(lines):
    parts = re.split(r'(?<=[.:!?])\s+', text)
    chunks = []
    for p in parts:
        while len(p) > 90:
            cut = p.rfind(', ', 0, 90); cut = cut + 1 if cut > 30 else p.rfind(' ', 0, 90)
            chunks.append(p[:cut].strip()); p = p[cut:].strip()
        chunks.append(p)
    n = sum(len(c) for c in chunks); at = starts[i]
    for c in chunks:
        span = dur[i] * len(c) / n; cues.append((at, at + span, c)); at += span
os.makedirs('cc', exist_ok=True)
for k, (a, b, c) in enumerate(cues):
    rows = textwrap.wrap(c, 58)
    tw = max(font.getbbox(r)[2] for r in rows); th = 40 * len(rows)
    im = Image.new('RGBA', (tw + 44, th + 22), (0, 0, 0, 0)); d = ImageDraw.Draw(im)
    d.rounded_rectangle([0, 0, im.width - 1, im.height - 1], 14, fill=(17, 19, 21, 215))
    for j, r in enumerate(rows):
        d.text(((im.width - font.getbbox(r)[2]) / 2, 9 + 40 * j), r, font=font, fill='white')
    im.save(f'cc/{k}.png')

cmd = ['ffmpeg', '-v', 'error', '-y', '-ss', f'{trim:.2f}', '-t', f'{raw_total:.2f}', '-i', src]
for i in range(len(lines)): cmd += ['-i', f'vo/n{i}.wav']
for k in range(len(cues)): cmd += ['-i', f'cc/{k}.png']
nv = len(lines)
sel = ''.join(f"*not(between(t,{a:.2f},{b:.2f}))" for a, b in cuts)
f = f"[0:v]fps=30,select='1{sel}',setpts=N/30/TB,format=yuv420p,fade=t=in:st=0:d=0.6,fade=t=out:st={total - 1:.2f}:d=1[v0];"
prev = 'v0'
for k, (a, b, c) in enumerate(cues):
    f += f"[{prev}][{nv + 1 + k}:v]overlay=(W-w)/2:H-h-34:enable='between(t,{a:.2f},{b:.2f})'[c{k}];"; prev = f'c{k}'
for i in range(nv):
    ms = int(starts[i] * 1000); f += f"[{i + 1}:a]adelay={ms}|{ms},apad[a{i}];"
f += ''.join(f'[a{i}]' for i in range(nv)) + f"amix=inputs={nv}:normalize=0,atrim=0:{total:.2f},loudnorm=I=-16:TP=-1.5[aout]"
cmd += ['-filter_complex', f, '-map', f'[{prev}]', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'slow', '-crf', '24',
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-movflags', '+faststart', 'purser-demo.mp4']
subprocess.run(cmd, check=True)
print(len(cues), 'cues', f'{total:.1f}s', 'cuts', [(round(a,1), round(b,1)) for a, b in cuts])
