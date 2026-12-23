#!/usr/bin/env python3
"""Assemble the Vigil demo video from real evidence (screenshots, logs) and say() narration.

Re-dub one shot:  say -v <voice> -r 172 -o audio/shotN.aiff -f vo/shotN.txt  then re-run this script.
"""
import json, os, re, subprocess, sys, textwrap
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(ROOT, '..', '..'))
OUT = os.path.join(ROOT, 'out'); os.makedirs(OUT, exist_ok=True)
W, H, FPS = 1920, 1080, 30
PAD = 0.6  # silence after each narration
BG, FG, DIM = (13, 17, 23), (230, 237, 243), (139, 148, 158)
GREEN, RED, YEL, CYAN = (63, 185, 80), (248, 81, 73), (210, 153, 34), (121, 192, 255)
MENLO = '/System/Library/Fonts/Menlo.ttc'


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit('FAILED: ' + ' '.join(cmd[:6]) + '\n' + r.stderr[-1500:])
    return r.stdout


def dur(path):
    return float(run(['ffprobe', '-v', 'quiet', '-show_entries', 'format=duration', '-of', 'csv=p=0', path]).strip())


def font(size, bold=False):
    return ImageFont.truetype(MENLO, size, index=1 if bold else 0)


def sans(size, bold=False):
    return ImageFont.truetype('/System/Library/Fonts/Helvetica.ttc', size, index=1 if bold else 0)


# ---------------------------------------------------------------- neon helpers
from PIL import ImageFilter
DIN = '/System/Library/Fonts/Supplemental/DIN Alternate Bold.ttf'
PINK, NCYAN, NYEL, NBG = (255, 47, 185), (46, 242, 255), (255, 240, 77), (5, 4, 13)


def din(size):
    return ImageFont.truetype(DIN, size)


def backdrop(t=0.0):
    """Near-black navy with a violet glow at the bottom and slanted rain streaks."""
    im = Image.new('RGB', (W, H), NBG)
    px = ImageDraw.Draw(im)
    for y in range(H // 2, H):
        k = (y - H / 2) / (H / 2)
        c = (int(5 + 55 * k * k), int(4 + 12 * k * k), int(13 + 90 * k * k))
        px.line([(0, y), (W, y)], fill=c)
    for i in range(-10, 60):
        x0 = i * 46 + int(t * 40) % 46
        px.line([(x0, 0), (x0 - 330, H)], fill=(24, 24, 46), width=1)
    return im


def glow_text(im, xy, text, f, color, radius=(8, 26), core=(255, 255, 255), anchor='la'):
    for r in radius:
        layer = Image.new('RGB', im.size, (0, 0, 0))
        ImageDraw.Draw(layer).text(xy, text, font=f, fill=color, anchor=anchor)
        layer = layer.filter(ImageFilter.GaussianBlur(r))
        im.paste(Image.composite(layer, im, layer.convert('L').point(lambda v: min(255, v * 2))), (0, 0))
    ImageDraw.Draw(im).text(xy, text, font=f, fill=core, anchor=anchor)


def glow_rect(im, box, color, width=3, radius=18):
    layer = Image.new('RGB', im.size, (0, 0, 0))
    ImageDraw.Draw(layer).rounded_rectangle(box, 10, outline=color, width=width + 4)
    layer = layer.filter(ImageFilter.GaussianBlur(radius))
    im.paste(Image.composite(layer, im, layer.convert('L').point(lambda v: min(255, v * 2))), (0, 0))
    ImageDraw.Draw(im).rounded_rectangle(box, 10, outline=color, width=width)


def card(path, lines):
    """Neon end card. lines: (text, size, kind) where kind is pink, cyan, yellow or dim."""
    im = backdrop()
    col = {'pink': PINK, 'cyan': NCYAN, 'yellow': NYEL, 'dim': DIM}
    y = 300
    for text, size, kind in lines:
        f = din(size)
        if kind == 'dim':
            ImageDraw.Draw(im).text((W / 2, y), text, font=f, fill=DIM, anchor='ma')
        else:
            glow_text(im, (W / 2, y), text, f, col[kind], anchor='ma', core=(255, 235, 250) if kind == 'pink' else (235, 255, 255))
        y += int(size * 1.45)
    im.save(path)


IMG_BOX = (1840, 840)   # screenshots sit in this box, below the chapter tag and above the caption band
IMG_TOP = 100


def compose_still(img_path, out_png):
    im = backdrop()
    shot = Image.open(img_path).convert('RGB')
    r = min(IMG_BOX[0] / shot.width, IMG_BOX[1] / shot.height)
    shot = shot.resize((int(shot.width * r), int(shot.height * r)), Image.LANCZOS)
    x, y = (W - shot.width) // 2, IMG_TOP + (IMG_BOX[1] - shot.height) // 2
    glow_rect(im, (x - 3, y - 3, x + shot.width + 3, y + shot.height + 3), PINK, width=2, radius=16)
    im.paste(shot, (x, y))
    im.save(out_png)


# ---------------------------------------------------------------- stills (static: no zoom)
def still_clip(images, audio, total, out):
    """images: list of (path, share). Each is shown still, framed on the neon backdrop; audio padded with silence."""
    shares = sum(s for _, s in images)
    parts = []
    for i, (img, s) in enumerate(images):
        seg = total * s / shares
        png = os.path.join(OUT, f'_still{i}.png')
        compose_still(img, png)
        part = os.path.join(OUT, f'_part{i}.mp4')
        run(['ffmpeg', '-y', '-loop', '1', '-framerate', str(FPS), '-i', png, '-t', f'{seg:.3f}', '-vf', 'format=yuv420p',
             '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', part])
        parts.append(part)
    lst = os.path.join(OUT, '_list.txt')
    open(lst, 'w').write(''.join(f"file '{p}'\n" for p in parts))
    vid = os.path.join(OUT, '_vid.mp4')
    run(['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-c', 'copy', vid])
    mux(vid, audio, total, out)


# ---------------------------------------------------------------- animated intro
STAGES = [('SCOUT', 'reads real Sonar issues'), ('TEST', 'writes a test that fails'), ('FIX', 'makes it pass'),
          ('VERIFY', 'code checks, no model judge'), ('PR', 'only with a receipt')]


def intro_clip(audio, total, out):
    n = int(total * FPS)
    fdir = os.path.join(OUT, '_intro'); os.makedirs(fdir, exist_ok=True)
    for f in os.listdir(fdir):
        os.remove(os.path.join(fdir, f))
    t_title, t_pipe0 = 0.0, 3.2
    t_pipe1 = total - 2.4
    xs = [int(W * (0.12 + 0.19 * i)) for i in range(5)]
    cy = 700
    big, mid, small = din(190), din(46), din(30)
    base = None
    for k in range(n):
        t = k / FPS
        im = backdrop(t * 0.6)
        a = min(1.0, t / 1.0)
        c = tuple(int(v * a) for v in PINK)
        glow_text(im, (W / 2, 190), 'VIGIL', big, c, anchor='ma', core=tuple(int(v * a) for v in (255, 227, 246)))
        if t > 1.2:
            a2 = min(1.0, (t - 1.2) / 1.0)
            glow_text(im, (W / 2, 430), 'the wildest-dream crew whose fixes prove themselves', mid, tuple(int(v * a2) for v in NCYAN), radius=(6, 18), anchor='ma',
                      core=tuple(int(v * a2) for v in (235, 255, 255)))
        d = ImageDraw.Draw(im)
        for i, (name, sub) in enumerate(STAGES):
            ts = t_pipe0 + (t_pipe1 - t_pipe0) * i / 5
            on = t >= ts
            x = xs[i]
            if i < 4:
                x2 = xs[i + 1]
                d.line([(x + 90, cy), (x2 - 90, cy)], fill=(70, 60, 110), width=3)
                if t >= ts + 0.4:
                    prog = min(1.0, (t - ts - 0.4) / 0.5)
                    d.line([(x + 90, cy), (x + 90 + (x2 - x - 180) * prog, cy)], fill=NCYAN, width=4)
            box = (x - 90, cy - 55, x + 90, cy + 55)
            if on:
                col = GREEN if name == 'PR' else (PINK if i % 2 == 0 else NCYAN)
                glow_rect(im, box, col, width=3, radius=14)
                d = ImageDraw.Draw(im)
                d.text((x, cy), name, font=din(44), fill=(255, 255, 255), anchor='mm')
                age = min(1.0, (t - ts) / 0.5)
                if age > 0:
                    sc = tuple(int(v * age) for v in (200, 210, 225))
                    d.text((x, cy + 105), sub, font=sans(26), fill=sc, anchor='ma')
            else:
                d.rounded_rectangle(box, 10, outline=(60, 52, 96), width=2)
                d.text((x, cy), name, font=din(44), fill=(70, 64, 100), anchor='mm')
        if t >= t_pipe1:
            a3 = min(1.0, (t - t_pipe1) / 0.6)
            glow_text(im, (W / 2, 900), 'No receipt, no PR.', din(64), tuple(int(v * a3) for v in NYEL), radius=(6, 20), anchor='ma',
                      core=tuple(int(v * a3) for v in (255, 252, 220)))
        im.save(os.path.join(fdir, f'f{k:05d}.png'))
    vid = os.path.join(OUT, '_intro.mp4')
    run(['ffmpeg', '-y', '-framerate', str(FPS), '-i', os.path.join(fdir, 'f%05d.png'), '-vf', 'format=yuv420p',
         '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', vid])
    mux(vid, audio, total, out)


def still_full(png, total, out):
    """A ready-made 1920x1080 card, shown as is."""
    vid = os.path.join(OUT, '_full.mp4')
    run(['ffmpeg', '-y', '-loop', '1', '-framerate', str(FPS), '-i', png, '-t', f'{total:.3f}', '-vf', 'format=yuv420p',
         '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', vid])
    mux(vid, None, total, out)


# ---------------------------------------------------------------- captions and chapter tags
SPOKEN = [('S nine thirty', 'S930'), ('bottle dot py', 'bottle.py'), ('S I G K I L L', 'SIGKILL'), ('sha.', 'SHA.'), ('sha,', 'SHA,'),
          ('Exit seventy five', 'Exit 75'), ('ten different crash points', '10 different crash points'), ('eighteen rounds', '18 rounds'),
          ('six-hour', '6-hour'), ('six hours', '6 hours'), ('S one seven six three', 'S1763'), ('Sonar bugs', 'Sonar bugs')]
CHAPTERS = {'c1': None, 'c2': '01  THE MORNING REPORT', 'c3': '02  THE RECEIPT', 'c4': '03  THE PULL REQUESTS', 'c4b': '04  SONAR GATE + TIRION',
            'c5': '05  PULL THE PLUG', 'c6': '06  THE 6-HOUR RUN', 'c9': '07  WATCH, STATUS, BABYSIT', 'c7': '08  THE HONEST NUMBERS', 'c8': None}


def display(text):
    for a, b in SPOKEN:
        text = text.replace(a, b)
    return ' '.join(text.split())


def chunks(text, limit=84):
    """Split narration into caption-sized pieces at sentence ends, then commas, then spaces."""
    out = []
    for sent in re.split(r'(?<=[.!?])\s+', text.strip()):
        if len(sent) <= limit:
            out.append(sent); continue
        parts, cur = re.split(r'(?<=[,:;])\s+', sent), ''
        for part in parts:
            if cur and len(cur) + len(part) + 1 > limit:
                out.append(cur); cur = part
            else:
                cur = (cur + ' ' + part).strip()
        if cur:
            out.append(cur)
    final = []
    for c in out:
        while len(c) > limit * 1.3:
            cut = c.rfind(' ', 0, limit)
            final.append(c[:cut]); c = c[cut + 1:]
        final.append(c)
    return final


def caption_png(text, tag, out):
    im = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    if text:
        f = sans(44, True)
        lines = textwrap.wrap(text, 58)
        lh = 58
        boxw = max(d.textlength(l, font=f) for l in lines) + 70
        boxh = lh * len(lines) + 26
        x0, y1 = (W - boxw) / 2, H - 46
        d.rounded_rectangle((x0, y1 - boxh, x0 + boxw, y1), 14, fill=(5, 4, 13, 214), outline=(255, 47, 185, 255), width=2)
        for i, l in enumerate(lines):
            d.text((W / 2, y1 - boxh + 13 + i * lh), l, font=f, fill=(255, 255, 255, 255), anchor='ma')
    if tag:
        f = din(30)
        tw = d.textlength(tag, font=f)
        d.rounded_rectangle((W - 60 - tw - 44, 22, W - 60, 74), 6, fill=(5, 4, 13, 225), outline=(46, 242, 255, 255), width=2)
        d.text((W - 60 - 22, 48), tag, font=f, fill=(46, 242, 255, 255), anchor='rm')
    im.save(out)


def srt_time(t):
    ms = int(round(t * 1000)); h, ms = divmod(ms, 3600000); m, ms = divmod(ms, 60000); s_, ms = divmod(ms, 1000)
    return f'{h:02d}:{m:02d}:{s_:02d},{ms:03d}'


def captions_and_tags(clips, narr, durs, base, final):
    """Burn captions (from the narration text) and chapter tags onto the finished video; also write an .srt."""
    events, tags, offset = [], [], 0.0   # events: (start, end, text)
    for c in clips:
        name = os.path.basename(c)[:-4]
        clip_d = durs[name]
        if CHAPTERS.get(name):
            tags.append((offset + 0.3, offset + min(clip_d, 5.0), CHAPTERS[name]))
        for rel, shot in narr.get(name, []):
            text = display(open(os.path.join(ROOT, 'vo', shot + '.txt')).read())
            pieces = chunks(text)
            total_c = sum(len(x) for x in pieces)
            sd = dur(os.path.join(ROOT, 'audio', shot + '.aiff'))
            t = offset + rel
            for pc in pieces:
                seg = sd * len(pc) / total_c
                events.append((t, t + seg, pc)); t += seg
        offset += clip_d
    total = offset
    cuts = sorted({0.0, total} | {x for e in events for x in e[:2]} | {x for g in tags for x in g[:2]})
    lst, n = [], 0
    for a_, b_ in zip(cuts, cuts[1:]):
        if b_ - a_ < 0.02:
            continue
        mid = (a_ + b_) / 2
        text = next((e[2] for e in events if e[0] <= mid < e[1]), '')
        tag = next((g[2] for g in tags if g[0] <= mid < g[1]), '')
        png = os.path.join(OUT, f'_cap{n:04d}.png'); caption_png(text, tag, png); n += 1
        lst.append((png, b_ - a_))
    cl = os.path.join(OUT, '_caps.txt')
    with open(cl, 'w') as fh:
        for png, dd in lst:
            fh.write(f"file '{png}'\nduration {dd:.3f}\n")
        fh.write(f"file '{lst[-1][0]}'\n")
    run(['ffmpeg', '-y', '-i', base, '-f', 'concat', '-safe', '0', '-i', cl, '-filter_complex',
         '[1:v]fps=30,format=rgba[c];[0:v][c]overlay=0:0:format=auto,format=yuv420p[v]', '-map', '[v]', '-map', '0:a',
         '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-c:a', 'copy', '-movflags', '+faststart', final])
    with open(os.path.join(OUT, 'vigil-demo.srt'), 'w') as fh:
        for i, (a_, b_, t_) in enumerate(events, 1):
            fh.write(f'{i}\n{srt_time(a_)} --> {srt_time(b_)}\n{t_}\n\n')


def mux(vid, audio, total, out):
    if audio:
        run(['ffmpeg', '-y', '-i', vid, '-i', audio, '-af', f'apad,aresample=44100', '-ac', '2',
             '-t', f'{total:.3f}', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', out])
    else:
        run(['ffmpeg', '-y', '-i', vid, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
             '-t', f'{total:.3f}', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', out])


# ---------------------------------------------------------------- terminal renderer
class Term:
    """events: list of (t_seconds, text, color, kind) ; kind 'line' appears at t, 'type' is typed char by char."""

    def __init__(self, title, size=27):
        self.title, self.f, self.fb = title, font(size), font(size, True)
        self.lh = int(size * 1.5)
        d = ImageDraw.Draw(Image.new('RGB', (10, 10)))
        self.cw = d.textlength('M', font=self.f)
        self.cols = int((W - 140) / self.cw)

    def frame(self, lines, banner=None):
        im = Image.new('RGB', (W, H), BG)
        d = ImageDraw.Draw(im)
        d.rectangle([0, 0, W, 54], fill=(22, 27, 34))
        for i, c in enumerate([(255, 95, 86), (255, 189, 46), (39, 201, 63)]):
            d.ellipse([22 + i * 30, 18, 38 + i * 30, 34], fill=c)
        d.text((130, 14), self.title, font=self.f, fill=DIM)
        maxlines = (H - 54 - 60) // self.lh
        y = 80
        for text, color in lines[-maxlines:]:
            d.text((70, y), text, font=self.f, fill=color)
            y += self.lh
        if banner:
            d.rectangle([0, H - 70, W, H], fill=(30, 36, 44))
            d.text((70, H - 54), banner, font=self.fb, fill=YEL)
        return im


def render_terminal(events, total, out_video, title, banner_fn=None, size=27):
    term = Term(title, size)
    n = int(total * FPS)
    p = subprocess.Popen(['ffmpeg', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(FPS),
                          '-i', '-', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', out_video],
                         stdin=subprocess.PIPE, stderr=subprocess.DEVNULL)
    for i in range(n):
        t = i / FPS
        lines = []
        for ev in events:
            et, text, color, kind = ev
            if t < et:
                continue
            if kind == 'type':
                shown = min(len(text), int((t - et) * 38))
                cur = '█' if (int(t * 2) % 2 == 0 and shown < len(text)) else ''
                lines.append((text[:shown] + cur, color))
            else:
                lines.append((text, color))
        # wrap
        wrapped = []
        for text, color in lines:
            for j, seg in enumerate(textwrap.wrap(text, term.cols, subsequent_indent='    ', drop_whitespace=False) or ['']):
                wrapped.append((seg, color))
        banner = banner_fn(t) if banner_fn else None
        p.stdin.write(term.frame(wrapped, banner).tobytes())
    p.stdin.close(); p.wait()


def color_for(line):
    if '[' in line[:4] and '/4]' in line[:8]: return CYAN
    if re.search(r'killed|SIGKILL', line): return RED
    if re.search(r'outcome=verified|lockfiles: 0|orphan tirion processes: 0', line): return GREEN
    if line.startswith('===') : return DIM
    return FG


# ---------------------------------------------------------------- main
def main():
    A = lambda n: os.path.join(ROOT, 'audio', f'{n}.aiff')
    S = lambda n: os.path.join(ROOT, 'shots', n)
    d = {n: dur(A(n)) for n in ['shot1', 'shot2', 'shot3', 'shot4', 'shot8', 'shot5a', 'shot5b', 'shot5c', 'shot5d', 'shot6', 'shot7', 'shot9a']}
    clips = []
    narr = {}   # clip name -> [(start inside the clip, shot name)]

    def add(out, *spans):
        clips.append(out)
        narr[os.path.basename(out)[:-4]] = list(spans)

    # neon end card (no title card: the animated intro opens the video)
    card(S('end.png'), [('VIGIL', 150, 'pink'), ('Scout, test, fix, verify, PR. No receipt, no PR.', 44, 'cyan'),
                       ('github.com/Keerthi-k6/vigil', 54, 'yellow'),
                       ('Built with Tirion and Omega, gated by SonarQube. Every screen is real output; evidence is in runs/.', 28, 'dim')])
    out = os.path.join(OUT, 'c1.mp4'); intro_clip(A('shot1'), d['shot1'] + PAD, out); add(out, (0, 'shot1'))

    plan = [
        ('c2', 'shot2', [(S('s9-report-html.png'), 1), (S('s9-report-lower.png'), 1.15)]),
        ('c3', 'shot3', [(S('s3-receipt.png'), 1), (S('s3-receipt-b.png'), 1)]),
        ('c4', 'shot4', [(S('s4-pr1.png'), 3), (S('s4-pr1-commits.png'), 2), (S('s4-pr2.png'), 3)]),
        ('c4b', 'shot8', [(S('s8-sonar.png'), 1), (S('s8-tirion.png'), 1)]),
    ]
    for name, shot, imgs in plan:
        out = os.path.join(OUT, name + '.mp4')
        still_clip(imgs, A(shot), d[shot] + PAD, out); add(out, (0, shot))

    # shot 5: terminal playback of the REAL transcript
    log = [l.rstrip('\n') for l in open(os.path.join(REPO, 'runs', 'demo-kill-restart.log'))]
    log = [l for l in log]
    # split phases at the [n/4] markers
    idx = [i for i, l in enumerate(log) if re.match(r'\[\d/4\]', l)]
    head = log[:idx[0]]
    phases = [log[idx[k]:(idx[k + 1] if k + 1 < len(idx) else len(log))] for k in range(4)]
    names = ['shot5a', 'shot5b', 'shot5c', 'shot5d']
    gap = 0.4
    LEAD = 1.4
    starts, t = [], LEAD
    for n in names:
        starts.append(t); t += d[n] + gap
    total5 = t + PAD
    ev = [(0.3, '$ tools/demo-kill-restart.sh bottle-cand', GREEN, 'type')]
    ev.append((1.1, head[0], DIM, 'line'))
    for k, ph in enumerate(phases):
        body = [l for l in ph if l.strip() != '' ]
        t0 = starts[k] + 0.2
        span = max(1.0, d[names[k]] * 0.55)
        for j, l in enumerate(body):
            if k == 3 and (l.startswith('run=') or l.startswith('===')):
                continue  # revealed after the time-lapse
            ev.append((t0 + span * j / max(1, len(body)), l, color_for(l), 'line'))
    resume_start = starts[3] + 0.2 + d['shot5d'] * 0.25
    result = [l for l in phases[3] if l.startswith('run=')][0]
    result_t = starts[3] + d['shot5d'] * 0.62
    ev.append((result_t, result, GREEN, 'line'))
    ev.append((starts[3] + d['shot5d'] * 0.80, log[-1], DIM, 'line'))

    def banner5(t):
        if resume_start <= t < result_t:
            frac = (t - resume_start) / (result_t - resume_start)
            sec = int(frac * 109)
            return f'TIME-LAPSE of the real resume   elapsed {sec // 60:02d}:{sec % 60:02d} of 01:49   (05:25:48Z to 05:27:37Z)'
        return None

    vid = os.path.join(OUT, '_t5.mp4')
    render_terminal(ev, total5, vid, 'vigil: kill -9 recovery demo (recorded transcript, runs/demo-kill-restart.log)', banner5)
    # audio: narration pieces with gaps
    wavs = []
    lead = os.path.join(OUT, '_lead.wav')
    run(['ffmpeg', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', str(LEAD), lead]); wavs.append(lead)
    for n in names:
        w = os.path.join(OUT, f'_{n}.wav')
        run(['ffmpeg', '-y', '-i', A(n), '-ar', '44100', '-ac', '2', '-af', f'apad=pad_dur={gap}', w]); wavs.append(w)
    lst = os.path.join(OUT, '_alist.txt'); open(lst, 'w').write(''.join(f"file '{w}'\n" for w in wavs))
    a5 = os.path.join(OUT, '_a5.wav'); run(['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-c', 'copy', a5])
    out = os.path.join(OUT, 'c5.mp4'); mux(vid, a5, total5, out); add(out, *[(starts[i], n) for i, n in enumerate(names)])

    # shot 6: real logs + Tirion's own words
    rounds = [l.rstrip('\n') for l in open(os.path.join(REPO, 'runs', 'qualifying', 'rounds.log'))]
    hold = [l.strip() for l in open(os.path.join(REPO, 'runs', 'qualifying', 'hold.log')) if l.strip().startswith('held:')]
    tj = lambda f: json.load(open(os.path.join(REPO, 'runs', '2026-12-17T05-00-39Z', 'tirion', f)))['final_text']
    q1, q2 = tj('AaKAoQlReYfQzW3YsBZ1-test-2.json'), tj('AaKAoQm8eYfQzW3YsBZ2-test-2.json')
    total6 = d['shot6'] + PAD
    ev6 = [(0.3, '$ cat runs/qualifying/rounds.log', GREEN, 'type')]
    T = total6
    for j, l in enumerate(rounds):
        ev6.append((1.2 + j * 0.45, l, RED if 'LedgerLock' in l else (GREEN if 'finished' in l else FG), 'line'))
    t_hold0 = 0.22 * T
    t_hold1 = 0.50 * T
    ev6.append((t_hold0 - 0.5, '', FG, 'line'))
    ev6.append((t_hold0 - 0.4, '$ cat runs/qualifying/hold.log      # one tick every 5 minutes', GREEN, 'line'))
    for j, l in enumerate(hold):
        ev6.append((t_hold0 + (t_hold1 - t_hold0) * j / len(hold), l, DIM if j < len(hold) - 1 else GREEN, 'line'))
    t_q = 0.56 * T
    ev6.append((t_q, '', FG, 'line'))
    ev6.append((t_q + 0.1, 'Tirion, on libtmux S5443 (its own words):', CYAN, 'line'))
    def quote(src, frags):
        flat = ' '.join(src.replace('**', '').split())
        for fr in frags:
            assert fr in flat, f'quote fragment not in Tirion text: {fr}'
        return ' [...] '.join(frags)
    c = quote(q1, ['I wrote no test, because this finding is a false positive.',
                   "the constant mirrors tmux's own fallback, `/tmp/tmux-<euid>/<name>`, used when `$TMUX_TMPDIR` is unset.",
                   'it never creates, opens, writes or trusts anything in `/tmp`.'])
    ev6.append((t_q + 0.8, '"' + c + '"', FG, 'line'))
    t_q2 = t_q + 0.21 * T
    ev6.append((t_q2, '', FG, 'line'))
    ev6.append((t_q2 + 0.1, 'Tirion, on libtmux S1763 (its own words):', CYAN, 'line'))
    c = quote(q2, ['I wrote no test, because this finding is a false positive.',
                   'Deleting the dead lines, which is the obvious fix, changes no behavior. So no test can fail on the current code and pass after the fix.'])
    ev6.append((t_q2 + 0.8, '"' + c + '"', FG, 'line'))
    vid6 = os.path.join(OUT, '_t6.mp4')

    def banner6(t):
        if t_hold0 <= t < t_hold1 + 1:
            return f'TIME-LAPSE: the real 6 h 2 m hold window (05:00Z to 11:03Z), {len(hold)} ticks'
        return None
    render_terminal(ev6, total6, vid6, 'vigil: the untouched qualifying run (runs/qualifying/)', banner6, size=25)
    out = os.path.join(OUT, 'c6.mp4'); mux(vid6, A('shot6'), total6, out); add(out, (0, 'shot6'))

    # shot 9: the new features, real output
    st = [l.rstrip('\n') for l in open(os.path.join(ROOT, 'real', 'status.txt'))][:4]
    nl = [l.rstrip('\n') for l in open(os.path.join(ROOT, 'real', 'night.txt'))]
    total9 = d['shot9a'] + PAD
    ev9 = [(0.3, '$ tail -n 6 runs/watch/night.log   # excerpt, 18 real rounds', GREEN, 'type')]
    for j, l in enumerate(nl):
        ev9.append((1.3 + j * 0.5, l, DIM if l == '...' else (GREEN if 'finished' in l and 'watch' in l else FG), 'line'))
    t_s = 0.62 * total9
    ev9.append((t_s - 0.2, '', FG, 'line'))
    ev9.append((t_s, '$ node src/cli.ts status   # excerpt', GREEN, 'type'))
    for j, l in enumerate(st):
        ev9.append((t_s + 1.0 + j * 0.4, l, FG, 'line'))
    vid9 = os.path.join(OUT, '_t9.mp4')
    render_terminal(ev9, total9, vid9, 'vigil: watch and status (runs/watch/)', None, size=24)
    out = os.path.join(OUT, 'c9.mp4'); mux(vid9, A('shot9a'), total9, out); add(out, (0, 'shot9a'))

    # shot 7
    out = os.path.join(OUT, 'c7.mp4')
    still_clip([(S('s7-lesson.png'), 3), (S('s7-matrix-pr.png'), 2)], A('shot7'), d['shot7'] + PAD, out); add(out, (0, 'shot7'))

    # end card
    out = os.path.join(OUT, 'c8.mp4'); still_full(S('end.png'), 4.5, out); add(out)

    # concat (re-encode for uniform params), then burn captions and chapter tags
    lst = os.path.join(OUT, '_final.txt'); open(lst, 'w').write(''.join(f"file '{c}'\n" for c in clips))
    base = os.path.join(OUT, '_base.mp4')
    run(['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
         '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', base])
    durs = {os.path.basename(c)[:-4]: dur(c) for c in clips}
    final = os.path.join(OUT, 'vigil-demo.mp4')
    captions_and_tags(clips, narr, durs, base, final)
    print('DONE', final, f'{dur(final):.1f}s')


if __name__ == '__main__':
    main()
