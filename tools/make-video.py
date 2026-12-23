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


# ---------------------------------------------------------------- cards
def card(path, lines):
    im = Image.new('RGB', (W, H), BG)
    d = ImageDraw.Draw(im)
    y = 330
    for text, size, bold, color in lines:
        f = sans(size, bold)
        w = d.textlength(text, font=f)
        d.text(((W - w) / 2, y), text, font=f, fill=color)
        y += int(size * 1.6)
    im.save(path)


# ---------------------------------------------------------------- stills
def still_clip(images, audio, total, out):
    """images: list of (path, share). Gentle zoom on each; audio padded with silence."""
    shares = sum(s for _, s in images)
    parts = []
    for i, (img, s) in enumerate(images):
        seg = total * s / shares
        n = int(seg * FPS)
        part = os.path.join(OUT, f'_part{i}.mp4')
        vf = ("scale=3840:2160:force_original_aspect_ratio=decrease,"
              "pad=3840:2160:(ow-iw)/2:(oh-ih)/2:color=0x0d1117,"
              f"zoompan=z='min(1+0.00035*on,1.09)':d={n}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s={W}x{H}:fps={FPS},format=yuv420p")
        run(['ffmpeg', '-y', '-loop', '1', '-i', img, '-vf', vf, '-frames:v', str(n),
             '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', part])
        parts.append(part)
    lst = os.path.join(OUT, '_list.txt')
    open(lst, 'w').write(''.join(f"file '{p}'\n" for p in parts))
    vid = os.path.join(OUT, '_vid.mp4')
    run(['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-c', 'copy', vid])
    mux(vid, audio, total, out)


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
    d = {n: dur(A(n)) for n in ['shot1', 'shot2', 'shot3', 'shot4', 'shot8', 'shot5a', 'shot5b', 'shot5c', 'shot5d', 'shot6', 'shot7', 'shot9a', 'shot9b']}
    clips = []

    # title + end cards
    card(S('title.png'), [('Vigil', 120, True, FG), ('The night crew whose fixes prove themselves.', 46, False, CYAN),
                         ('WeMakeDevs Night Shift hackathon', 30, False, DIM)])
    card(S('end.png'), [('github.com/Keerthi-k6/vigil', 64, True, FG),
                       ('Scout, test, fix, verify, PR. No receipt, no PR.', 40, False, CYAN),
                       ('Built with Tirion and Omega. Evidence in runs/.', 30, False, DIM),
                       ('Narration is a synthesized voice (macOS say). Every screen is real output from the overnight run.', 26, False, DIM)])
    out = os.path.join(OUT, 'c0.mp4'); still_clip([(S('title.png'), 1)], None, 2.5, out); clips.append(out)

    # shots 1-4, 7 (stills)
    plan = [
        ('c1', 'shot1', [(S('s1-readme.png'), 1)]),
        ('c2', 'shot2', [(S('s2-report-a.png'), 1), (S('s2-report-b.png'), 2)]),
        ('c3', 'shot3', [(S('s3-receipt.png'), 1), (S('s3-receipt-b.png'), 1)]),
        ('c4', 'shot4', [(S('s4-pr1.png'), 3), (S('s4-pr1-commits.png'), 2), (S('s4-pr2.png'), 3)]),
        ('c4b', 'shot8', [(S('s8-sonar.png'), 1), (S('s8-tirion.png'), 1)]),
    ]
    for name, shot, imgs in plan:
        out = os.path.join(OUT, name + '.mp4')
        still_clip(imgs, A(shot), d[shot] + PAD, out); clips.append(out)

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
    out = os.path.join(OUT, 'c5.mp4'); mux(vid, a5, total5, out); clips.append(out)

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
    out = os.path.join(OUT, 'c6.mp4'); mux(vid6, A('shot6'), total6, out); clips.append(out)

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
    out = os.path.join(OUT, 'c9.mp4'); mux(vid9, A('shot9a'), total9, out); clips.append(out)
    out = os.path.join(OUT, 'c9b.mp4')
    still_clip([(S('s9-report-html.png'), 1)], A('shot9b'), d['shot9b'] + PAD, out); clips.append(out)

    # shot 7
    out = os.path.join(OUT, 'c7.mp4')
    still_clip([(S('s7-lesson.png'), 3), (S('s7-matrix-pr.png'), 2)], A('shot7'), d['shot7'] + PAD, out); clips.append(out)

    # end card
    out = os.path.join(OUT, 'c8.mp4'); still_clip([(S('end.png'), 1)], None, 4.0, out); clips.append(out)

    # concat (re-encode for uniform params)
    lst = os.path.join(OUT, '_final.txt'); open(lst, 'w').write(''.join(f"file '{c}'\n" for c in clips))
    final = os.path.join(OUT, 'vigil-demo.mp4')
    run(['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
         '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', final])
    print('DONE', final, f'{dur(final):.1f}s')


if __name__ == '__main__':
    main()
