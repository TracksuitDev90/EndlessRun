#!/usr/bin/env python3
"""Sculpt the ghost detective and write assets/specter/runner.json + runner.bin.

The eighth runner, Specter, sculpted the way the others are (build.py: every
garment one signed-distance field of volumes blended smoothly into each
other, polygonised, skinned by which volume owns each point, linework drawn
by the game's character shader) to his reference sheet
(tools/characters/specter-sheet.jpg): a short Victorian detective, dead
since the 1800s and still dressed for work - about seven heads tall (1.48 m
to the top of his head, a little over 1.55 m to the crown of his hat), lean
and long in the limb. A handsome, angular face: high cheekbones, a long
straight nose, a firm jaw and a square chin; a small curled mustache (the
shader draws his eyes, brows and lopsided smile). Dark hair falling out from
under a crooked tweed deerstalker - a forelock over his brow, curls over his
ears, longer waves at the nape. A checked brown capelet over his shoulders;
under it a sleeveless checked coat open down the front, a half-belt and a
brass buckle across the back; an ochre waistcoat, brass buttons and a brass
watch chain; a cream shirt, its sleeves rolled to the elbow and its tail
hanging out under the waistcoat; brown knee breeches buttoned below the knee.
His forearms, hands, neck, head and shins are a ghost's: the game draws
them translucent (src/game/specter.js, FS_SPECTER_GHOST in shaders.js);
everything he wears and carries is solid.

In his right fist, a brass magnifying glass on a turned wooden handle; at
the left corner of his mouth, a bent wooden pipe (its bowl is where the
game's smoke rises from). Bare feet, toes and all: he floats a few inches
over the road and never needs shoes.

Run from the repository root:

    pip install numpy scipy scikit-image fast-simplification
    python3 tools/runner/specter.py

Coordinates are the game's: meters, y up, the runner facing -z (his right
is +x).
"""

import math
import os
import sys
import time

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
import build as B  # noqa: E402
from build import V, smin, smax, smooth, ellipsoid, round_cone, stroke, round_box, Prim, rot_x, rot_y, rot_z, Garment, rigid, by_y, by_axis, along  # noqa: E402
# (the fisherman's lofts and frames; importing him also teaches the
# exporter to take meshes made directly)
from fisher import unit, lst, yloft, aloft, torus_axis, cyl  # noqa: E402

OUT = os.path.join(os.path.dirname(__file__), '..', '..', 'assets', 'specter')
SIDES = [(-1, 'L'), (1, 'R')]
FW = V(0, 0, -1)

# --------------------------------------------------------------------------------
# rig: the game's skeleton, proportioned to his sheet - a short, lean man,
# about seven heads to the top of his head (1.48 m), long in the shin, the
# knee at 0.44 m, the ankle low over a bare foot. The arms are bound a
# little out so his sleeves are modelled clear of his sides.
# --------------------------------------------------------------------------------

HIP_Y = 0.8
HIP_JOINT = (0.078, 0.745)
THIGH = 0.27
SHIN = 0.4
TOE = (0.05, 0.118)
CHEST_Y = 1.04
SHOULDER = (0.146, 1.168)
UPPER_ARM = 0.255
FOREARM = 0.225
ARM_REST = 0.2
NECK_Y = 1.215
HEAD_Y = 1.27
KNEE_Y = HIP_JOINT[1] - THIGH
ANKLE_Y = KNEE_Y - SHIN
FOOT_X = 0.084

# the head (cranium centre, radii): long and narrow, a man's
CRAN = ((0, 1.397, 0.018), (0.079, 0.088, 0.09))
EYE = (0.031, 1.383)  # (x, y) of each eye's centre, drawn on by the shader
MOUTH = (1.318, -0.09)  # (y, z)
NOSE = (0.0, 1.352, -0.108)

# the pipe at the left corner of his mouth: its stem from his lips, the
# shank, and the bowl (its centre, radius, half height); smoke rises from
# the top of the bowl
PIPE = dict(
    stem=[V(-0.019, 1.317, -0.083), V(-0.027, 1.307, -0.104), V(-0.034, 1.293, -0.126), V(-0.039, 1.281, -0.144)],
    shank=[V(-0.039, 1.281, -0.144), V(-0.042, 1.272, -0.158)],
    bowl=V(-0.044, 1.272, -0.172), bowlR=0.0128, bowlH=0.0165,
)
PIPE_TOP = PIPE['bowl'] + V(0, PIPE['bowlH'], 0)

# the deerstalker: built in its own frame (head space, then tipped askew
# about HAT_PIV - lower over his right ear - and turned a little)
HAT_PIV = V(0.0, 1.44, 0.01)
HAT_R = rot_y(0.1) @ rot_z(-0.16) @ rot_x(0.07)

bone = B.bone
BONES, IDX = B.BONES, B.IDX


def arm_frame(s):
    d = V(s * math.sin(ARM_REST), -math.cos(ARM_REST), 0)
    S = V(s * SHOULDER[0], SHOULDER[1], 0)
    E = S + UPPER_ARM * d
    W = E + FOREARM * d
    out = V(s * math.cos(ARM_REST), math.sin(ARM_REST), 0)
    return S, E, W, d, out


def grip_frame(s):
    """Where a handle runs through each fist, and which way (toward the
    thumb: forward, with the arm hanging)."""
    S, E, W, dn, out = arm_frame(s)
    return W + 0.058 * dn - 0.024 * out, FW


# The magnifying glass in his right fist (bind space): the turned handle
# through his fist along the grip, a brass ferrule, and the ring and its
# lens beyond, the lens facing down his arm (so up his forearm when he
# raises it: facing forward, down the road).
def glass_frame():
    A, ax = grip_frame(1)
    S, E, W, dn, out = arm_frame(1)
    butt = A - ax * 0.045
    neck = A + ax * 0.058
    fer = neck + ax * 0.014
    ring_r = 0.044
    c = fer + ax * (ring_r + 0.004)
    return dict(A=A, ax=ax, dn=dn, out=out, butt=butt, neck=neck, fer=fer, c=c, R=ring_r)


GLASS = glass_frame()


# The capelet hangs from a collar round the base of his neck and swings on
# three springs (its sides and its back), pivoting there; the shirt's tails
# hang from his hips on two (front and back).
CAPE_PIV = {'capeL': V(-0.07, 1.205, 0.0), 'capeR': V(0.07, 1.205, 0.0), 'capeB': V(0.0, 1.21, 0.05)}
TAIL_PIV = {'tailF': V(0.0, 0.86, -0.08), 'tailB': V(0.0, 0.88, 0.085)}

# springy hair: [bone, pivot (body space), how they swing]
HAIR_BONES = [
    ('tuftF', (0.022, 1.425, -0.07), dict(f=3.0, z=0.18, k=0.8, lim=0.3)),
    ('tuftL', (-0.07, 1.39, 0.0), dict(f=3.4, z=0.2, k=0.6, lim=0.22)),
    ('tuftR', (0.07, 1.39, 0.0), dict(f=3.3, z=0.2, k=0.6, lim=0.22)),
    ('tuftB', (0.0, 1.355, 0.075), dict(f=2.6, z=0.16, k=1.1, lim=0.38)),
]


def build_rig():
    bone('body', None, (0, 0, 0))
    bone('hips', 'body', (0, HIP_Y, 0))
    bone('spine', 'hips', (0, 0.1, 0))
    bone('chest', 'spine', (0, CHEST_Y - HIP_Y - 0.1, 0))
    bone('neck', 'chest', (0, NECK_Y - CHEST_Y, 0))
    bone('head', 'neck', (0, HEAD_Y - NECK_Y, 0))
    for name, piv, _ in HAIR_BONES:
        bone(name, 'head', V(*piv) - V(0, HEAD_Y, 0))
    for s, L in SIDES:
        bone('clav' + L, 'chest', (s * 0.05, SHOULDER[1] - CHEST_Y, 0))
        bone('arm' + L, 'clav' + L, (s * (SHOULDER[0] - 0.05), 0, 0), (0, 0, 1), s * ARM_REST)
        bone('fore' + L, 'arm' + L, (0, -UPPER_ARM, 0))
        bone('hand' + L, 'fore' + L, (0, -FOREARM, 0))
        bone('thigh' + L, 'hips', (s * HIP_JOINT[0], HIP_JOINT[1] - HIP_Y, 0))
        bone('shin' + L, 'thigh' + L, (0, -THIGH, 0))
        bone('foot' + L, 'shin' + L, (0, -SHIN, 0))
        bone('toe' + L, 'foot' + L, (0, -TOE[0], -TOE[1]))
    # the capelet's springs, from the chest; the shirttails', from the hips
    for n, p in CAPE_PIV.items():
        bone(n, 'chest', p - V(0, CHEST_Y, 0))
    for n, p in TAIL_PIV.items():
        bone(n, 'hips', p - V(0, HIP_Y, 0))
    # the glass, in his right fist (the game bobs it there)
    W = B.BONES[IDX['handR']]['world'][:3, 3]
    bone('glass', 'handR', (GLASS['A'] - W) @ _arm_rot(1))
    bone('sim', None, (0, 0, 0))


def _arm_rot(s):
    # (the hanging arm's bind turn, undone: body -> the hand's own frame)
    c, si = math.cos(s * ARM_REST), math.sin(s * ARM_REST)
    return np.array([[c, -si, 0], [si, c, 0], [0, 0, 1]])


MAT = dict(skin=1, hair=2, shirt=3, waistcoat=4, tweed=5, coat=6, breeches=7, hat=8, brass=9, lens=10, wood=11, stem=12)

# --------------------------------------------------------------------------------
# the body under his clothes: a mannequin lofted to his proportions (a lean
# man, 1.48 m to the top of his head: shoulders 0.3 m across, the chest
# 0.18 deep, legs 0.75 to the hip). Little of it is drawn - his neck, his
# forearms, his shins - but every garment is shaped round it.
# --------------------------------------------------------------------------------

BODY = dict(
    y=[0.66, 0.72, 0.79, 0.86, 0.93, 0.99, 1.05, 1.1, 1.14, 1.175, 1.2, 1.22, 1.236],
    rx=[0.105, 0.128, 0.134, 0.124, 0.112, 0.112, 0.12, 0.126, 0.128, 0.12, 0.1, 0.072, 0.05],
    rz=[0.078, 0.088, 0.09, 0.083, 0.078, 0.08, 0.086, 0.088, 0.085, 0.077, 0.066, 0.054, 0.044],
    cz=[0.018, 0.018, 0.016, 0.01, 0.005, 0.002, 0.0, 0.0, 0.003, 0.007, 0.01, 0.012, 0.012],
)
ARM_R = ([0.0, 0.07, 0.18, UPPER_ARM, 0.36, UPPER_ARM + FOREARM], [0.04, 0.04, 0.035, 0.032, 0.03, 0.024])


def body_torso(k=0.0, dz=0.0, bottom=0.04, top=0.02):
    """The torso, k m out from his skin."""
    B_ = BODY
    return yloft(B_['y'], np.array(B_['rx']) + k, np.array(B_['rz']) + k, cz=np.array(B_['cz']) + dz, bottom=bottom, top=top)


def body_arms(k=0.0, start=0.03):
    arms = []
    for s, _ in SIDES:
        S, E, W, d, out = arm_frame(s)
        arms.append(aloft(S, d, ARM_R[0], np.array(ARM_R[1]) + k, side=out, start=start))
    return arms


def shell(prim, t, lo=None, hi=None):
    """A thin skin over a volume: its own outside and, t inside it, an inside."""

    def fn(p):
        d = prim(p)
        return np.maximum(d, -(d + t))

    return Prim(fn, prim.lo if lo is None else lo, prim.hi if hi is None else hi)


def onto(prim, p, lift, steps=8):
    """A point pulled onto the surface of a volume, lifted off it by lift."""
    q = np.array([p], float)
    for _ in range(steps):
        g = B.gradient(prim, q)
        q = q - (prim(q) - lift)[:, None] * g
    return q[0]


# --------------------------------------------------------------------------------
# head and neck (a ghost's: drawn translucent by the game)
# --------------------------------------------------------------------------------


def head_prims():
    # a lean, angular face: long, narrow through the temples, the cheekbones
    # set high and sharp with the cheeks falling in under them, a firm jaw
    # angled down to a square chin
    cran = ellipsoid(*CRAN)
    face = ellipsoid((0, 1.358, -0.028), (0.057, 0.084, 0.066))
    bones = [ellipsoid((s * 0.044, 1.374, -0.052), (0.02, 0.012, 0.02)) for s, _ in SIDES]
    jaw = [round_cone((s * 0.05, 1.324, 0.006), (s * 0.016, 1.274, -0.06), 0.016, 0.0145) for s, _ in SIDES]
    chin = round_box((0, 1.27, -0.066), (0.017, 0.015, 0.013), 0.01)
    return cran, face, bones, jaw, chin


def skull(p):
    cran, face, bones, jaw, chin = head_prims()
    d = smin(cran(p), face(p), 0.045)
    for b in bones:
        d = smin(d, b(p), 0.02)
    for j in jaw:
        d = smin(d, j(p), 0.03)
    d = smin(d, chin(p), 0.022)
    # (the cheeks falling in under the cheekbones)
    for s, _ in SIDES:
        d = smax(d, -ellipsoid((s * 0.061, 1.334, -0.063), (0.019, 0.021, 0.025))(p), 0.018)
    return d


def g_head():
    cran, face, bones, jaw, chin = head_prims()
    brow = [ellipsoid((s * 0.03, 1.405, -0.078), (0.028, 0.009, 0.013)) for s, _ in SIDES]
    bridge = round_cone((0, 1.402, -0.088), (0, 1.36, -0.106), 0.0068, 0.0085)
    tip = ellipsoid(NOSE, (0.0108, 0.0098, 0.0105))
    wings = [ellipsoid((s * 0.0105, 1.347, -0.096), (0.0075, 0.0068, 0.0072)) for s, _ in SIDES]
    lips = ellipsoid((0, 1.319, -0.083), (0.024, 0.008, 0.01))
    ears = [ellipsoid((s * 0.08, 1.374, 0.018), (0.011, 0.026, 0.017), rot_y(s * 0.35)) for s, _ in SIDES]
    # the neck: slender, a hint of the windpipe in front, flowing up into
    # the jaw and the back of the skull and down into the shirt's collar
    neck = yloft([1.15, 1.2, 1.24, 1.28, 1.33], [0.05, 0.043, 0.037, 0.039, 0.052], [0.048, 0.042, 0.039, 0.042, 0.056],
                 cz=[0.01, 0.012, 0.016, 0.02, 0.022], bottom=0.01, top=0.02)
    apple = ellipsoid((0, 1.235, -0.03), (0.01, 0.014, 0.008))

    def field(p):
        d = skull(p)
        for b in brow:
            d = smin(d, b(p), 0.018)
        d = smin(d, bridge(p), 0.012)
        d = smin(d, tip(p), 0.008)
        for w in wings:
            d = smin(d, w(p), 0.006)
        d = smin(d, lips(p), 0.01)
        for e in ears:
            d = smin(d, e(p), 0.006)
        d = smin(d, neck(p), 0.03)
        return smin(d, apple(p), 0.012)

    head = rigid('head')
    owners = [(cran, head), (face, head), (chin, head), (bridge, head), (tip, head), (lips, head)]
    owners += [(c, head) for c in bones + jaw + wings + brow]
    n_ear = len(owners)
    owners += [(e, head) for e in ears]
    owners += [(neck, by_y([(1.17, 'chest'), (1.225, 'neck'), (1.3, 'head')])), (apple, by_y([(1.2, 'neck'), (1.28, 'head')]))]

    def details(p, n, own):
        # x: on the ears; y: what it is (0 the head and neck)
        ear = own[:, n_ear] + own[:, n_ear + 1]
        return np.stack([ear, np.zeros(len(p)), np.zeros(len(p)), np.zeros(len(p))], 1)

    return Garment('head', MAT['skin'], 0.0014, (-0.115, 1.13, -0.13), (0.115, 1.5, 0.12), field, owners, 6400, details=details, outline=0.55)


# --------------------------------------------------------------------------------
# hair, falling out from under the hat, and the mustache
# --------------------------------------------------------------------------------


def on_cran(theta, elev, lift=0.0):
    """A point on the cranium at azimuth theta (0 = front, + toward his
    right) and elevation elev, lifted off it along its normal; and the normal."""
    c, r = V(*CRAN[0]), V(*CRAN[1])
    u = V(math.sin(theta) * math.cos(elev), math.sin(elev), -math.cos(theta) * math.cos(elev))
    p0 = c + r * u
    n = u / r ** 2
    n /= np.linalg.norm(n)
    return p0 + n * lift, n


def cran_project(p, lift):
    c, r = V(*CRAN[0]), V(*CRAN[1])
    q = (p - c) / r
    u = q / np.linalg.norm(q)
    p0 = c + r * u
    n = u / r
    n /= np.linalg.norm(n)
    return p0 + n * lift, n


HAIR_T = 0.007


class Lock:
    """A lock of hair: a ribbon swept along a path over his head, broad at
    its root, narrowing to a point; lying close and lifting off toward its
    tip, curling. (The fisherman's, laid on this head.)"""

    def __init__(self, theta, elev, length, width, sweep=0.0, turn=0.0, lift=0.004, curl=0.01, thick=0.011, fwd=0.0, drop=0.0):
        D = math.pi / 180
        p, n = on_cran(theta * D, elev * D, 0.0)
        down = V(0, -1, 0) + V(0, 0, -fwd)
        t = down - n * (down @ n)
        t /= np.linalg.norm(t)
        t = self.rot(t, n, sweep * D)
        K = 12
        pts, nrm = [], []
        q = p
        for k in range(K + 1):
            s = k / K
            off = HAIR_T + 0.003 + lift * math.sin(0.5 * math.pi * min(1, s * 1.6)) + curl * s ** 2.5
            on, nn = cran_project(q, off)
            # (below the skull's widest the locks hang free of it, falling)
            on = on + V(0, -drop * s * s, 0)
            pts.append(on)
            nrm.append(nn)
            t = t - nn * (t @ nn)
            t = self.rot(t / np.linalg.norm(t), nn, turn * D / K)
            q = on + t * (length / K)
        self.p = np.array(pts)
        self.n = np.array(nrm)
        self.s = np.linspace(0, 1, K + 1)
        self.w = width * (1 - 0.82 * self.s ** 1.25) + 0.0015
        self.h = thick * (1 - 0.55 * self.s) + 0.001
        m = width + 0.01
        self.lo, self.hi = self.p.min(0) - m, self.p.max(0) + m

    @staticmethod
    def rot(v, axis, a):
        axis = axis / np.linalg.norm(axis)
        return v * math.cos(a) + np.cross(axis, v) * math.sin(a) + axis * (axis @ v) * (1 - math.cos(a))

    def fn(self, p):
        out = np.full(len(p), 1.0)
        for k in range(len(self.p) - 1):
            a, b = self.p[k], self.p[k + 1]
            ab = b - a
            L2 = ab @ ab
            u = np.clip(((p - a) @ ab) / L2, 0, 1)
            q = p - (a + u[:, None] * ab)
            nn = self.n[k] + (self.n[k + 1] - self.n[k]) * u[:, None]
            nn /= np.linalg.norm(nn, axis=1, keepdims=True)
            t = ab / math.sqrt(L2)
            bb = np.cross(t, nn)
            w = self.w[k] + (self.w[k + 1] - self.w[k]) * u
            h = self.h[k] + (self.h[k + 1] - self.h[k]) * u
            qb = (q * bb).sum(1)
            qn = (q * nn).sum(1)
            qt = q @ t
            e = np.sqrt((qb / w) ** 2 + (qn / h) ** 2 + (qt / h) ** 2)
            out = np.minimum(out, (e - 1) * h)
        return out

    def prim(self):
        return Prim(self.fn, self.lo, self.hi)


def hairline(p):
    # by angle round the head (0 = front, pi/2 = over the ear, pi = the
    # nape): across the forehead under the brim, down in front of the ear
    # to a sideburn, round the ear, down to a low nape
    th = np.abs(np.arctan2(p[:, 0], -(p[:, 2] - 0.014)))
    return np.interp(th, [0, 0.5, 0.9, 1.12, 1.26, 1.38, 1.62, 1.9, 2.3, 2.7, math.pi], [1.432, 1.43, 1.41, 1.37, 1.36, 1.41, 1.415, 1.35, 1.3, 1.285, 1.28])


def hair_locks():
    """Dark, wavy hair, cut long for his day and never cut since: from under
    the hat a forelock curling down over his right brow, a couple more
    escaping the front brim; curls bunched out over his ears, tips flicking
    up; and at the back, waves falling to his collar, the longest curling
    out over it (the ones the game peels wisps off)."""
    L = []
    # the forelock and the front: out from under the brim, down over the forehead
    for th, el, ln, w, sw, tu, cu in [(20, 40, 0.06, 0.02, -14, 46, 0.014), (-16, 42, 0.04, 0.017, 10, -30, 0.008), (40, 36, 0.038, 0.016, -24, 30, 0.01)]:
        L.append(('F', Lock(th, el, ln, w, sweep=sw, turn=tu, lift=0.006, curl=cu, thick=0.009, fwd=0.6)))
    # the sides: out from under the hat over the tops of the ears, the tips
    # flicking up and back
    for s in (-1, 1):
        for th, el, ln, w, sw, tu, cu in [(64, 26, 0.034, 0.018, 30, 40, 0.01), (112, 18, 0.05, 0.022, -10, 30, 0.014), (132, 12, 0.056, 0.022, -14, 24, 0.014)]:
            L.append(('L' if s < 0 else 'R', Lock(s * th, el, ln, w, sweep=-s * sw, turn=-s * tu, lift=0.007, curl=cu, thick=0.009)))
    # the back: waves down the nape to the collar, curling out at their ends
    for th, el, ln, w, sw, tu, cu, dr in [(148, 8, 0.07, 0.026, -10, 22, 0.016, 0.006), (166, 10, 0.078, 0.028, 4, -18, 0.014, 0.008), (-168, 10, 0.076, 0.028, -6, 20, 0.016, 0.008),
                                          (-150, 8, 0.07, 0.026, 10, -24, 0.016, 0.006), (180, 18, 0.07, 0.03, 0, 14, 0.012, 0.006)]:
        L.append(('B', Lock(th, el, ln, w, sweep=sw, turn=tu, lift=0.007, curl=cu, thick=0.01, drop=dr)))
    return L


def mustache_prims():
    """A small mustache, waxed and curled: from under his nose out along his
    upper lip, the ends turned up in a little curl."""
    out = []
    for s, _ in SIDES:
        pts = [V(s * 0.003, 1.3335, -0.099), V(s * 0.013, 1.3305, -0.097), V(s * 0.023, 1.326, -0.091), V(s * 0.032, 1.3255, -0.083), V(s * 0.0375, 1.331, -0.077), V(s * 0.0355, 1.3375, -0.077), V(s * 0.0305, 1.336, -0.08)]
        out.append(stroke(pts, [0.0042, 0.0052, 0.0044, 0.0032, 0.0024, 0.0018, 0.0013]))
    return out


def g_hair():
    hat_in = hat_volume(-0.002)

    def cap(p):
        return skull(p) - HAIR_T

    base = Prim(cap, (-0.12, 1.25, -0.13), (0.12, 1.5, 0.13))
    locks = hair_locks()
    prims = [(g, l.prim()) for g, l in locks]
    stache = mustache_prims()

    def field(p):
        d = smax(base(p), hairline(p) - p[:, 1], 0.008)
        for g, q in prims:
            d = smin(d, q(p), 0.005)
        # (none of it through the hat)
        d = smax(d, -hat_in(p), 0.004)
        for q in stache:
            d = np.minimum(d, q(p))
        return d

    bones = {'F': 'tuftF', 'L': 'tuftL', 'R': 'tuftR', 'B': 'tuftB'}
    owners = [(base, rigid('head'))]
    for g, q in prims:
        b = bones[g]
        owners.append((q, by_y([(1.31, b), (1.4, 'head')]) if g != 'F' else by_y([(1.38, b), (1.43, 'head')])))
    n_st = len(owners)
    owners += [(q, rigid('head')) for q in stache]

    def details(p, n, own):
        # x: on a lock (strands are drawn along them), y: up the head, z: the
        # mustache, w: down the back (where wisps peel off)
        st = own[:, n_st] + own[:, n_st + 1]
        return np.stack([1 - own[:, 0] - st, p[:, 1], st, smooth(1.36, 1.28, p[:, 1]) * (p[:, 2] > 0.02)], 1)

    g = Garment('hair', MAT['hair'], 0.0016, (-0.14, 1.2, -0.13), (0.14, 1.5, 0.17), field, owners, 5200, tau=0.006, details=details, outline=0.6)
    g.sparse = True
    return g


# --------------------------------------------------------------------------------
# the deerstalker, sitting askew
# --------------------------------------------------------------------------------


def to_hat(p):
    return (p - HAT_PIV) @ HAT_R + HAT_PIV


def from_hat(q):
    return (q - HAT_PIV) @ HAT_R.T + HAT_PIV


HAT_C = V(0.0, 1.432, 0.016)  # the crown's centre (hat frame)
HAT_RAD = V(0.093, 0.1, 0.104)
HAT_RIM = dict(front=1.428, side=1.392, back=1.378)


def hat_rim(q):
    th = np.arctan2(q[:, 0], -(q[:, 2] - HAT_C[2]))
    c = np.cos(th)
    return np.where(c > 0, HAT_RIM['side'] + (HAT_RIM['front'] - HAT_RIM['side']) * c, HAT_RIM['side'] + (HAT_RIM['back'] - HAT_RIM['side']) * -c)


def hat_crown_fn(q, k=0.0):
    c = HAT_C
    e = (q - c) / (HAT_RAD + k)
    k0 = np.sqrt((e * e).sum(1))
    k1 = np.sqrt((((q - c) / (HAT_RAD + k) ** 2) ** 2).sum(1))
    d = k0 * (k0 - 1) / np.maximum(k1, 1e-9)
    # six panels: a gentle seam between each, the crown a little peaked
    return smax(d, hat_rim(q) - q[:, 1], 0.004)


def hat_volume(k=0.0):
    """The hat's crown as a volume in body space (k: grown by)."""
    lo = HAT_C - HAT_RAD - 0.03
    hi = HAT_C + HAT_RAD + 0.03
    corners = np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])])
    w = from_hat(corners)
    return Prim(lambda p: hat_crown_fn(to_hat(p), k), w.min(0), w.max(0))


def peak(q, sgn):
    """A peak (sgn -1 the front, +1 the back): a stiff half-oval of cloth
    out from the crown's rim, curving down a little."""
    zc = HAT_C[2] + sgn * HAT_RAD[2] * 0.82
    y0 = (HAT_RIM['front'] if sgn < 0 else HAT_RIM['back']) + 0.004
    x = q[:, 0]
    z = (q[:, 2] - zc) * sgn
    # (curving down toward its edge, and round to the sides)
    y = q[:, 1] - (y0 - 0.32 * np.maximum(z, 0) ** 1.4 - 0.9 * x * x)
    r = np.sqrt((x / 0.078) ** 2 + (np.maximum(z, 0) / 0.058) ** 2)
    e = (r - 1) * 0.05
    return smax(np.maximum(e, -z - 0.03), np.abs(y) - 0.0032, 0.0025)


def bow_prims():
    """The ear flaps, tied up over the crown in a bow."""
    top = HAT_C + V(0, HAT_RAD[1] - 0.004, 0)
    knot = ellipsoid(top + V(0, 0.005, 0), (0.01, 0.007, 0.008))
    loops = [torus_axis(top + V(s * 0.016, 0.007, 0), V(-s * 0.55, 1, 0.25), 0.01, 0.0036) for s, _ in SIDES]
    tails = [stroke([top + V(s * 0.006, 0.004, 0.004), top + V(s * 0.016, -0.004, 0.022), top + V(s * 0.022, -0.016, 0.034)], [0.004, 0.0034, 0.0026]) for s, _ in SIDES]
    flaps = []
    for s, _ in SIDES:
        # each flap folded up flat against the crown's side (a layer of the
        # same cloth over it), its ribbon running up from its tip to the bow
        def flap(q, s=s):
            x, y, z = q[:, 0] * s, q[:, 1], q[:, 2] - HAT_C[2]
            patch = np.maximum.reduce([0.05 - x, np.abs(z) - 0.03 - 0.25 * np.maximum(0, y - HAT_C[1]), HAT_RIM['side'] + 0.008 - y, y - HAT_C[1] - 0.045])
            return smax(hat_crown_fn(q, 0.0045), patch, 0.004)

        flaps.append(Prim(flap, HAT_C - 0.12, HAT_C + 0.12))
        tip = HAT_C + V(s * (HAT_RAD[0] - 0.004), 0.04, 0.0)
        flaps.append(stroke([tip, top + V(s * 0.03, -0.012, 0.0), top + V(s * 0.01, 0.003, 0.0)], [0.0022, 0.0022, 0.0026]))
    return knot, loops, tails, flaps


def g_hat():
    knot, loops, tails, flaps = bow_prims()
    extras = [knot] + loops + tails + flaps

    def field_hat(q):
        d = hat_crown_fn(q)
        d = np.minimum(d, peak(q, -1))
        d = np.minimum(d, peak(q, 1))
        for x in extras:
            d = smin(d, x(q), 0.002)
        return d

    def field(p):
        return field_hat(to_hat(p))

    lo, hi = HAT_C - V(0.12, 0.08, 0.2), HAT_C + V(0.12, 0.13, 0.2)
    corners = np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])])
    w = from_hat(corners)
    whole = Prim(field, w.min(0), w.max(0))
    owners = [(whole, rigid('head'))]

    def details(p, n, own):
        # xyz: the hat's own frame (its check is drawn there), w: 0 the crown,
        # 1 a peak, 2 the bow and flaps
        q = to_hat(p)
        crown = hat_crown_fn(q)
        pk = np.minimum(peak(q, -1), peak(q, 1))
        bw = np.min([x(q) for x in extras], axis=0)
        part = np.where((bw < crown) & (bw < pk), 2.0, np.where(pk < crown, 1.0, 0.0))
        return np.stack([q[:, 0], q[:, 1], q[:, 2], part], 1)

    return Garment('hat', MAT['hat'], 0.0016, w.min(0), w.max(0), field, owners, 5200, details=details, outline=0.6)


# --------------------------------------------------------------------------------
# the shirt: its collar, its front (between the waistcoat's lapels), its
# tails hanging out under the waistcoat; and its sleeves, rolled to the elbow
# --------------------------------------------------------------------------------

WAIST = dict(hem=0.885, point=0.84, top_button=1.01, v=[(1.0, 0.0), (1.06, 0.022), (1.13, 0.045), (1.2, 0.06)])
TAIL = dict(hem=0.71)
CUFF_U = UPPER_ARM + 0.045  # the rolled cuff, down the arm


def shirt_tail_hem(p):
    # uneven: lower at the front and back than at the side slits, a wave
    az = np.arctan2(p[:, 0], -p[:, 2])
    return TAIL['hem'] + 0.035 * np.abs(np.sin(az)) ** 2 + 0.008 * np.sin(az * 5 + 1.0) + 0.005 * np.sin(az * 9 - 0.6)


def g_shirt():
    """A cream linen shirt worn loose: a soft collar open at the throat, its
    points lying over the capelet's collar; between the waistcoat's lapels
    its front; and under the waistcoat's hem its tails, hanging out over his
    breeches - fuller toward their hem, split at the sides."""
    torso = body_torso(0.004)
    flare = lambda p: 0.004 + 0.02 * smooth(0.9, 0.7, p[:, 1])
    tails = Prim(lambda p: torso(p) - flare(p), (-0.2, 0.6, -0.16), (0.2, 1.0, 0.16))
    front = Prim(lambda p: smax(torso(p), smax(p[:, 2] - 0.0, np.abs(p[:, 0]) - 0.075, 0.01), 0.004), (-0.12, 0.95, -0.14), (0.12, 1.24, 0.02))
    collar = torus_axis((0, 1.214, 0.012), V(0, 1, 0.22), 0.05, 0.009)
    points = []
    for s, _ in SIDES:
        a = V(s * 0.022, 1.212, -0.042)
        points.append(round_box(a + V(s * 0.012, -0.016, -0.004), (0.014, 0.022, 0.003), 0.003, rot_z(-s * 0.55) @ rot_x(-0.5)))
    neckhole = yloft([1.17, 1.4], [0.04, 0.045], [0.04, 0.045], cz=[0.014, 0.016], bottom=None, top=None)

    def throat(p):
        # the open throat: a V cut down the front to the second button
        x, y, z = p[:, 0], p[:, 1], p[:, 2]
        return smax(np.abs(x) - 0.004 - 0.25 * np.maximum(y - 1.1, 0), smax(z + 0.03, 1.1 - y, 0.01), 0.005)

    def field(p):
        y = p[:, 1]
        t = smax(tails(p), shirt_tail_hem(p) - y, 0.006)
        t = smax(t, y - 0.94, 0.01)
        # (split at the sides)
        slit = smax(np.abs(np.abs(p[:, 0]) - 0.13) - 0.0, np.abs(p[:, 2] - 0.012) - 0.006, 0.002)
        t = smax(t, -smax(slit, y - 0.79, 0.01), 0.004)
        t = smin(t, front(p), 0.004)
        t = smin(t, collar(p), 0.006)
        for q in points:
            t = smin(t, q(p), 0.003)
        t = smax(t, -neckhole(p), 0.003)
        return smax(t, -throat(p), 0.003)

    owners = [
        (tails, along(lambda p: p[:, 2], [(-0.03, 'tailF'), (0.03, 'tailB')])),
        (front, by_y([(1.0, 'spine'), (1.08, 'chest')])),
        (collar, by_y([(1.2, 'chest'), (1.23, 'neck')])),
    ] + [(q, rigid('chest')) for q in points]

    def details(p, n, own):
        # x: on the collar, y: on the tails (how far down them), z: side
        on_tail = own[:, 0]
        return np.stack([own[:, 2] + own[:, 3] + own[:, 4], on_tail * smooth(0.9, TAIL['hem'], p[:, 1]), np.sign(p[:, 0]), np.zeros(len(p))], 1)

    g = Garment('shirt', MAT['shirt'], 0.0024, (-0.2, 0.62, -0.15), (0.2, 1.25, 0.16), field, owners, 5000, tau=0.008, details=details, outline=0.55)
    # (the tails: hips at their top, the springs below)
    g.owners[0] = (tails, lambda p: _tail_weights(p))
    return g


def _tail_weights(p):
    y = p[:, 1]
    free = smooth(0.9, 0.78, y)
    back = smooth(-0.03, 0.03, p[:, 2])
    return [(IDX['hips'], 1 - free), (IDX['tailF'], free * (1 - back)), (IDX['tailB'], free * back)]


def g_sleeves():
    """The shirt's sleeves, full through the upper arm (they billow out from
    under the capelet) and rolled up thick just below the elbow."""
    parts, owners = [], []
    for s, L in SIDES:
        S, E, W, d, out = arm_frame(s)
        us = [0.0, 0.06, 0.14, 0.2, UPPER_ARM - 0.01, CUFF_U - 0.025, CUFF_U]
        rs = [0.047, 0.049, 0.048, 0.046, 0.044, 0.042, 0.041]
        sl = aloft(S + V(0, 0.01, 0), d, us, rs, side=out, start=0.03, end=0.004)
        roll = torus_axis(S + d * (CUFF_U - 0.008), d, 0.038, 0.011)
        roll2 = torus_axis(S + d * (CUFF_U + 0.008), d, 0.035, 0.0095)
        parts.append((sl, roll, roll2))
        w = by_axis(S, d, [(0.0, 'clav' + L), (0.06, 'arm' + L), (UPPER_ARM - 0.035, 'arm' + L), (UPPER_ARM + 0.02, 'fore' + L)])
        owners += [(sl, w), (roll, rigid('fore' + L)), (roll2, rigid('fore' + L))]

    def field(p):
        out = np.full(len(p), 1.0)
        for sl, roll, roll2 in parts:
            d = smin(sl(p), roll(p), 0.008)
            d = smin(d, roll2(p), 0.006)
            out = np.minimum(out, d)
        return out

    def details(p, n, own):
        # x: on the rolled cuff, y: along the arm
        cuff = own[:, 1] + own[:, 2] + own[:, 4] + own[:, 5]
        return np.stack([cuff, np.zeros(len(p)), np.zeros(len(p)), np.zeros(len(p))], 1)

    return Garment('sleeves', MAT['shirt'], 0.0022, (-0.36, 0.84, -0.09), (0.36, 1.25, 0.09), field, owners, 4200, tau=0.008, details=details, outline=0.6)


# --------------------------------------------------------------------------------
# the waistcoat: ochre, V-necked, buttoned in brass, pointed at the front;
# a watch pocket either side, and a brass chain looped between them
# --------------------------------------------------------------------------------

BUTTONS = [1.012, 0.973, 0.934, 0.895]


def waist_hem(p):
    x = np.abs(p[:, 0])
    # (two points either side of a little notch at the front, the hem
    # rising round to the back)
    front = smooth(0.0, -0.06, p[:, 2])
    pts = WAIST['point'] + (WAIST['hem'] - WAIST['point']) * smooth(0.06, 0.13, x)
    notch = 0.022 * np.exp(-((x / 0.014) ** 2))
    return WAIST['hem'] + (pts + notch - WAIST['hem']) * front


def v_open(p):
    x, y, z = np.abs(p[:, 0]), p[:, 1], p[:, 2]
    ys = [v[0] for v in WAIST['v']]
    ws = [v[1] for v in WAIST['v']]
    w = np.interp(y, ys, ws, left=-0.01, right=0.07)
    return smax(x - w, z + 0.02, 0.006)


def chain_path():
    # from a buttonhole down in a sagging loop to the left pocket and up to
    # the right, lying on the waistcoat
    ws = body_torso(0.0115)
    pts = []
    for t in np.linspace(0, 1, 11):
        x = -0.07 + 0.14 * t
        y = 0.925 - 0.05 * math.sin(math.pi * t) ** 1.2
        pts.append(onto(ws, V(x, y, -0.09), 0.003))
    return pts


def g_waistcoat():
    vest = body_torso(0.0085)
    arms = body_arms(0.017)
    buttons = [ellipsoid(onto(vest, V(0.0, y, -0.09), 0.002), (0.0055, 0.0055, 0.0035)) for y in BUTTONS]
    chain = stroke(chain_path(), [0.0022] * 11)
    fob = ellipsoid(onto(vest, V(0.072, 0.925, -0.085), 0.004), (0.006, 0.006, 0.004))

    def field(p):
        y = p[:, 1]
        d = smax(vest(p), waist_hem(p) - y, 0.004)
        d = smax(d, y - 1.205, 0.012)
        for a in arms:
            d = smax(d, -smax(a(p), 1.02 - y, 0.01), 0.012)
        d = smax(d, -v_open(p), 0.003)
        for b in buttons:
            d = smin(d, b(p), 0.002)
        d = np.minimum(d, chain(p))
        return np.minimum(d, fob(p))

    torso_w = by_y([(0.86, 'spine'), (0.98, 'spine'), (1.08, 'chest')])
    owners = [(vest, torso_w)] + [(b, torso_w) for b in buttons] + [(chain, torso_w), (fob, torso_w)]

    def mats(p, n, own):
        brass = own[:, 1:].sum(1)
        return np.where(brass > 0.5, MAT['brass'], MAT['waistcoat'])

    def details(p, n, own):
        # x: on the chain (its links are drawn), y: the front edge (piped)
        return np.stack([own[:, 1 + len(BUTTONS)], np.zeros(len(p)), np.zeros(len(p)), np.zeros(len(p))], 1)

    return Garment('waistcoat', MAT['waistcoat'], 0.0024, (-0.18, 0.78, -0.14), (0.18, 1.24, 0.13), field, owners, 5600, tau=0.006, details=details, mats=mats, outline=0.6)


# --------------------------------------------------------------------------------
# the checked coat under the capelet: sleeveless, open wide down the front,
# to his hips; a half-belt across the back with a brass buckle
# --------------------------------------------------------------------------------

COAT = dict(hem=0.79, top=1.19, belt=0.865)


def coat_open(p):
    x, y, z = np.abs(p[:, 0]), p[:, 1], p[:, 2]
    w = np.interp(y, [0.78, 0.88, 0.98, 1.08, 1.2], [0.145, 0.134, 0.118, 0.095, 0.07])
    return smax(x - w, z + 0.03, 0.008)


def coat_hem(p):
    az = np.arctan2(p[:, 0], -p[:, 2])
    return COAT['hem'] + 0.006 * np.sin(az * 4 + 0.4) + 0.012 * smooth(0.6, 1.0, np.cos(az))


def g_coat():
    body = body_torso(0.021)
    flare = lambda p: 0.008 * smooth(0.95, 0.79, p[:, 1])
    shellp = shell(Prim(lambda p: body(p) - flare(p), body.lo - 0.03, body.hi + 0.03), 0.006)
    arms = body_arms(0.03)
    belt = round_box((0, COAT['belt'], 0.1), (0.075, 0.012, 0.012), 0.005)
    buckle = round_box((0, COAT['belt'], 0.112), (0.014, 0.011, 0.004), 0.003)

    def belt_on(p):
        return smax(belt(p), -(body(p) - flare(p) - 0.004), 0.002)

    def buckle_on(p):
        return smax(buckle(p), -(body(p) - flare(p) - 0.008), 0.002)

    def field(p):
        y = p[:, 1]
        d = smax(shellp(p), coat_hem(p) - y, 0.003)
        d = smax(d, y - COAT['top'], 0.01)
        for a in arms:
            d = smax(d, -smax(a(p), 1.0 - y, 0.01), 0.01)
        d = smax(d, -coat_open(p), 0.004)
        d = smin(d, belt_on(p), 0.002)
        return np.minimum(d, buckle_on(p))

    torso_w = by_y([(0.82, 'hips'), (0.9, 'spine'), (1.0, 'spine'), (1.1, 'chest')])
    owners = [(shellp, torso_w), (Prim(belt_on, belt.lo, belt.hi), torso_w), (Prim(buckle_on, buckle.lo, buckle.hi), torso_w)]

    def mats(p, n, own):
        return np.where(own[:, 2] > 0.5, MAT['brass'], MAT['coat'])

    def details(p, n, own):
        # x: on the belt
        return np.stack([own[:, 1], np.zeros(len(p)), np.zeros(len(p)), np.zeros(len(p))], 1)

    return Garment('coat', MAT['coat'], 0.0026, (-0.2, 0.74, -0.15), (0.2, 1.22, 0.16), field, owners, 5000, tau=0.006, details=details, mats=mats, outline=0.6)


# --------------------------------------------------------------------------------
# the capelet: a short shoulder cape of the same check, open at the front,
# hanging from a turned-down collar round the base of his neck to just above
# his elbows, its hem a little worn and uneven
# --------------------------------------------------------------------------------

CAPE = dict(hem=0.955)


def cape_volume():
    # over the shoulders: the torso and the tops of the arms, grown out;
    # then dropping straight from the points of the shoulders and flaring
    torso = body_torso(0.026)
    arms = body_arms(0.022, start=0.05)
    drop = yloft([0.9, 0.98, 1.05, 1.11, 1.15], [0.242, 0.236, 0.228, 0.214, 0.178], [0.152, 0.148, 0.143, 0.136, 0.116],
                 cz=[0.026, 0.022, 0.018, 0.014, 0.01], bottom=None, top=0.04)

    def fn(p):
        d = torso(p)
        for a in arms:
            d = smin(d, a(p), 0.05)
        return smin(d, drop(p), 0.06)

    return Prim(fn, (-0.32, 0.86, -0.22), (0.32, 1.3, 0.22))


def cape_hem(p):
    az = np.arctan2(p[:, 0], p[:, 2])
    # (longest at the back, a touch shorter at the front edges; worn uneven)
    return CAPE['hem'] + 0.03 * smooth(0.2, 1.0, -np.cos(az)) + 0.006 * np.sin(az * 7 + 0.5) + 0.004 * np.sin(az * 13 - 1.1)


def cape_open(p):
    x, y, z = np.abs(p[:, 0]), p[:, 1], p[:, 2]
    w = np.interp(y, [0.9, 1.05, 1.15, 1.2, 1.24], [0.115, 0.1, 0.075, 0.055, 0.045])
    return smax(x - w, z + 0.02, 0.01)


def g_capelet():
    vol = cape_volume()
    sh = shell(vol, 0.0075)
    collar = torus_axis((0, 1.232, 0.012), V(0, 1, 0.2), 0.062, 0.012)
    neckhole = yloft([1.18, 1.45], [0.05, 0.055], [0.049, 0.053], cz=[0.014, 0.016], bottom=None, top=None)

    def field(p):
        y = p[:, 1]
        d = smax(sh(p), cape_hem(p) - y, 0.003)
        d = smin(d, collar(p), 0.008)
        d = smax(d, -neckhole(p), 0.004)
        return smax(d, -cape_open(p), 0.004)

    def weights(p):
        # the collar on the chest; the cape below it on its three springs -
        # its sides, out over the arms, carried a share of the way by the
        # upper arm under them
        x, y, z = p[:, 0], p[:, 1], p[:, 2]
        hang = smooth(1.2, 1.07, y)
        back = smooth(0.02, 0.1, z) * smooth(0.16, 0.08, np.abs(x))
        side = 1 - back
        armL = smooth(-0.13, -0.21, x) * smooth(1.16, 1.0, y) * 0.35
        armR = smooth(0.13, 0.21, x) * smooth(1.16, 1.0, y) * 0.35
        cl = hang * side * (x < 0)
        cr = hang * side * (x >= 0)
        cb = hang * back
        rest = 1 - hang
        out = [(IDX['chest'], rest), (IDX['capeB'], cb), (IDX['capeL'], cl * (1 - armL)), (IDX['capeR'], cr * (1 - armR)), (IDX['armL'], cl * armL), (IDX['armR'], cr * armR)]
        return out

    whole = Prim(field, (-0.32, 0.88, -0.2), (0.32, 1.27, 0.2))
    owners = [(whole, weights)]

    def details(p, n, own):
        # x: on the collar; y: how far down the cape (its hem is frayed a little)
        on_c = (collar(p) < sh(p) + 0.002).astype(float)
        return np.stack([on_c, smooth(1.22, CAPE['hem'], p[:, 1]), np.zeros(len(p)), np.zeros(len(p))], 1)

    return Garment('capelet', MAT['tweed'], 0.0026, (-0.32, 0.88, -0.2), (0.32, 1.27, 0.2), field, owners, 6000, tau=0.006, details=details, outline=0.7)


# --------------------------------------------------------------------------------
# the breeches: brown wool, full through the thigh, gathered into a band
# buttoned in brass just below each knee
# --------------------------------------------------------------------------------

BAND = dict(top=0.462, bot=0.43)
PELVIS = dict(y=[0.66, 0.7, 0.76, 0.82, 0.88, 0.92], rx=[0.118, 0.142, 0.15, 0.142, 0.13, 0.124], rz=[0.088, 0.1, 0.104, 0.098, 0.09, 0.088], cz=[0.018, 0.018, 0.016, 0.012, 0.008, 0.006])
BLEG = dict(y=[0.43, 0.44, 0.46, 0.475, 0.5, 0.54, 0.59, 0.64, 0.7, 0.76],
            r=[0.046, 0.047, 0.048, 0.058, 0.068, 0.074, 0.076, 0.075, 0.074, 0.071],
            cx=[FOOT_X, FOOT_X, FOOT_X, FOOT_X, 0.085, 0.086, 0.086, 0.085, 0.083, 0.08],
            cz=[0.004, 0.004, 0.004, 0.002, -0.006, -0.006, -0.002, 0.004, 0.008, 0.012])


def g_breeches():
    pelvis = yloft(PELVIS['y'], PELVIS['rx'], PELVIS['rz'], cz=PELVIS['cz'], bottom=0.04, top=0.01)
    legs = [yloft(BLEG['y'], BLEG['r'], np.array(BLEG['r']) * 1.03, cx=s * np.array(BLEG['cx']), cz=BLEG['cz'], bottom=0.004, top=0.04) for s, _ in SIDES]
    bands = [yloft([BAND['bot'], BAND['top']], [0.05, 0.05], [0.051, 0.051], cx=[s * FOOT_X] * 2, cz=[0.004] * 2, bottom=0.004, top=0.004) for s, _ in SIDES]
    buttons = [ellipsoid((s * (FOOT_X + 0.05), 0.446, -0.004), (0.004, 0.0062, 0.0062)) for s, _ in SIDES]

    def folds(p, s):
        x, y, z = p[:, 0] - s * 0.085, p[:, 1], p[:, 2]
        az = np.arctan2(z, x * s)
        # soft wool, gathered into the band: folds radiating up from it, and
        # sagging creases across the back of the knee
        g = smooth(0.58, 0.47, y) * smooth(0.455, 0.48, y)
        f = 0.004 * np.sin(az * 9 + y * 20 + s) * g
        back = smooth(0.2, 0.9, np.sin(az))
        for y0 in (0.5, 0.53):
            f = f + 0.003 * np.exp(-(((y - y0 - 0.015 * np.cos(az)) / 0.007) ** 2)) * back
        return -f

    def inseam(p):
        x, y = p[:, 0], p[:, 1]
        return np.maximum(np.abs(x) - (0.003 + np.maximum(0, 0.66 - y) * 0.25), y - 0.665)

    def field(p):
        d = pelvis(p)
        for (s, _), q in zip(SIDES, legs):
            d = smin(d, q(p) + folds(p, s), 0.03)
        d = smax(d, -inseam(p), 0.01)
        d = smax(d, p[:, 1] - 0.93, 0.01)
        for b in bands:
            d = smin(d, b(p), 0.004)
        for b in buttons:
            d = smin(d, b(p), 0.0015)
        return d

    kn = KNEE_Y
    owners = [(pelvis, rigid('hips'))]
    for q, (s, L) in zip(legs, SIDES):
        owners.append((q, by_y([(kn - 0.02, 'shin' + L), (kn + 0.04, 'thigh' + L), (0.66, 'thigh' + L), (0.78, 'hips')])))
    owners += [(b, rigid('shin' + L)) for b, (s, L) in zip(bands, SIDES)]
    owners += [(b, rigid('shin' + L)) for b, (s, L) in zip(buttons, SIDES)]

    def mats(p, n, own):
        return np.where(own[:, 5:7].sum(1) > 0.5, MAT['brass'], MAT['breeches'])

    def details(p, n, own):
        # x: on the band
        return np.stack([own[:, 3] + own[:, 4], np.zeros(len(p)), np.zeros(len(p)), np.zeros(len(p))], 1)

    return Garment('breeches', MAT['breeches'], 0.0026, (-0.2, 0.41, -0.14), (0.2, 0.95, 0.15), field, owners, 7000, tau=0.012, details=details, mats=mats, outline=0.7)


# --------------------------------------------------------------------------------
# his forearms and hands, his shins and bare feet (a ghost's)
# --------------------------------------------------------------------------------


def hand_parts(s, fist):
    S, E, W, dn, out = arm_frame(s)
    R = np.stack([out, dn, FW], 1)
    A, up = grip_frame(s)
    palm = round_box(W + 0.04 * dn - 0.003 * out, (0.016, 0.031, 0.034), 0.013, R)
    fingers = []
    for k in range(4):
        z = (k - 1.5) * 0.0165
        if fist:
            k0 = A + 0.028 * out + 0.004 * dn - z * up
            k1 = A + 0.011 * out + 0.026 * dn - z * up
            k2 = A - 0.021 * out + 0.019 * dn - z * up
            k3 = A - 0.027 * out - 0.004 * dn - z * up
        else:
            # loose: long fingers hanging, curled softly at each joint
            b0 = W + 0.07 * dn + 0.006 * out - z * up
            k0 = b0
            k1 = b0 + 0.026 * dn - 0.006 * out
            k2 = k1 + 0.018 * dn - 0.012 * out
            k3 = k2 + 0.01 * dn - 0.013 * out
        r = 0.0098 - 0.0009 * abs(k - 1.5)
        fingers.append(stroke([k0, k1, k2, k3], [r, r * 0.97, r * 0.92, r * 0.86]))
    if fist:
        thumb = stroke([W + 0.024 * dn - 0.017 * out + 0.026 * up, A - 0.024 * out + 0.029 * up, A - 0.004 * out + 0.03 * up + 0.02 * dn], [0.0115, 0.0102, 0.0088])
    else:
        thumb = stroke([W + 0.022 * dn - 0.016 * out + 0.024 * up, W + 0.05 * dn - 0.022 * out + 0.036 * up, W + 0.072 * dn - 0.02 * out + 0.034 * up], [0.011, 0.0095, 0.0082])
    return palm, fingers, thumb


def g_arms():
    """Lean forearms out of the rolled cuffs - the cords of their tendons
    showing at the wrist - and long-fingered hands: the right a fist round
    the glass's handle, the left hanging loose."""
    parts, owners = [], []
    for s, L in SIDES:
        S, E, W, dn, out = arm_frame(s)
        fore = aloft(S, dn, [CUFF_U - 0.03, UPPER_ARM + 0.06, UPPER_ARM + 0.12, UPPER_ARM + FOREARM - 0.03, UPPER_ARM + FOREARM + 0.012],
                     [0.035, 0.036, 0.032, 0.025, 0.023], k=0.85, side=out, start=0.01, end=0.012)
        palm, fingers, thumb = hand_parts(s, s > 0)
        ps = [fore, palm, thumb] + fingers
        parts.append(ps)
        owners += [(fore, by_axis(S, dn, [(UPPER_ARM + FOREARM - 0.02, 'fore' + L), (UPPER_ARM + FOREARM + 0.012, 'hand' + L)]))] + [(q, rigid('hand' + L)) for q in ps[1:]]

    A, ax = grip_frame(1)
    hole = round_cone(A - 0.08 * ax, A + 0.08 * ax, 0.0112, 0.0112)

    def field(p):
        out = np.full(len(p), 1.0)
        for ps in parts:
            d = smin(ps[0](p), ps[1](p), 0.018)
            d = smin(d, ps[2](p), 0.01)
            for q in ps[3:]:
                d = smin(d, q(p), 0.0055)
            out = np.minimum(out, d)
        return smax(out, -hole(p), 0.002)

    def details(p, n, own):
        # x: 0, y: 1 the forearm, 2 the hand; z: how far down the arm (m from
        # the shoulder); w: which side (-1 left, 1 right)
        hand = 1 - own[:, 0] - own[:, 7]
        S, E, W, dn, out = arm_frame(1)
        s = np.where(p[:, 0] < 0, -1.0, 1.0)
        u = (p[:, 1] - SHOULDER[1]) / -math.cos(ARM_REST)
        return np.stack([np.zeros(len(p)), 1 + hand, u, s], 1)

    g = Garment('arms', MAT['skin'], 0.0015, (-0.33, 0.55, -0.075), (0.33, 0.95, 0.075), field, owners, 6200, tau=0.006, details=details, outline=0.6)
    g.sparse = True
    return g


def g_legs():
    """Long, lean shins out of the knee bands, the bone sharp down their
    front, a calf behind; and bare feet: a narrow heel, a high arch, the
    ball of the foot and five toes, the big one longest, relaxed."""
    parts, owners = [], []
    for s, L in SIDES:
        x = s * FOOT_X
        shin = yloft([ANKLE_Y - 0.01, 0.12, 0.2, 0.29, 0.36, 0.42, 0.465], [0.026, 0.028, 0.032, 0.037, 0.039, 0.038, 0.037], [0.028, 0.03, 0.035, 0.042, 0.044, 0.041, 0.039],
                     cx=[x] * 7, cz=[0.004, 0.006, 0.01, 0.012, 0.01, 0.006, 0.004], bottom=0.01, top=0.01)
        heel = ellipsoid((x, 0.036, 0.028), (0.025, 0.032, 0.032))
        arch = round_cone((x, 0.045, 0.0), (x - s * 0.006, 0.028, -0.095), 0.03, 0.024)
        ball = ellipsoid((x - s * 0.006, 0.02, -0.112), (0.04, 0.02, 0.028))
        toes = []
        for k in range(5):
            # (the big toe on the inside, the rest stepping back and down)
            ox = x - s * (0.026 - k * 0.0128)
            z0 = -0.128 + 0.004 * k
            ln = [0.042, 0.032, 0.029, 0.025, 0.021][k]
            r = [0.0115, 0.0082, 0.0077, 0.0072, 0.0066][k]
            toes.append(stroke([V(ox, 0.019, z0), V(ox - s * 0.002 * k * 0.3, 0.015, z0 - ln * 0.6), V(ox - s * 0.002 * k * 0.4, 0.011, z0 - ln)], [r, r * 0.95, r * 0.9]))
        ps = [shin, heel, arch, ball] + toes
        parts.append(ps)
        ball_z = -TOE[1]
        owners += [(shin, by_y([(ANKLE_Y + 0.02, 'foot' + L), (ANKLE_Y + 0.05, 'shin' + L)])), (heel, rigid('foot' + L)), (arch, along(lambda p: -p[:, 2], [(0.08, 'foot' + L), (0.11, 'toe' + L)])),
                   (ball, along(lambda p: -p[:, 2], [(-ball_z - 0.012, 'foot' + L), (-ball_z + 0.004, 'toe' + L)]))]
        owners += [(t, rigid('toe' + L)) for t in toes]

    def field(p):
        out = np.full(len(p), 1.0)
        for ps in parts:
            d = smin(ps[0](p), ps[1](p), 0.02)
            d = smin(d, ps[2](p), 0.02)
            d = smin(d, ps[3](p), 0.016)
            for q in ps[4:]:
                d = smin(d, q(p), 0.005)
            out = np.minimum(out, d)
        return out

    def details(p, n, own):
        # y: 3 the shin, 4 the foot; z: height; w: side
        s = np.where(p[:, 0] < 0, -1.0, 1.0)
        foot = 1 - own[:, 0] - own[:, 9]
        return np.stack([np.zeros(len(p)), 3 + foot, p[:, 1], s], 1)

    g = Garment('legs', MAT['skin'], 0.0016, (-0.15, -0.012, -0.19), (0.15, 0.48, 0.07), field, owners, 6000, tau=0.006, details=details, outline=0.6)
    g.sparse = True
    return g


# --------------------------------------------------------------------------------
# what he carries: the magnifying glass and the pipe
# --------------------------------------------------------------------------------


def g_glass():
    G = GLASS
    ax, dn, out = G['ax'], G['dn'], G['out']
    # the handle: turned wood, a bead at its butt, swelling through his fist
    # and narrowing to the ferrule
    us = [-0.045, -0.04, -0.034, 0.0, 0.03, 0.05, 0.058]
    rs = [0.0085, 0.0105, 0.0088, 0.0112, 0.0102, 0.0078, 0.0072]
    handle = aloft(G['A'], ax, us, rs, side=out, start=0.003, end=0.002)
    fer = aloft(G['neck'], ax, [-0.002, 0.004, 0.012, 0.016], [0.0082, 0.0086, 0.0074, 0.0062], side=out, start=0.002, end=0.002)
    ring = torus_axis(G['c'], dn, G['R'], 0.0052)
    lens = ellipsoid(G['c'], (G['R'] - 0.001, G['R'] - 0.001, G['R'] - 0.001))

    def lens_fn(p):
        q = p - G['c']
        h = q @ dn
        return smax(lens(p), np.abs(h) - 0.0028, 0.002)

    lensP = Prim(lens_fn, lens.lo, lens.hi)

    def field(p):
        d = np.minimum(handle(p), fer(p))
        d = smin(d, ring(p), 0.003)
        return np.minimum(d, lensP(p))

    owners = [(handle, rigid('glass')), (fer, rigid('glass')), (ring, rigid('glass')), (lensP, rigid('glass'))]

    def mats(p, n, own):
        m = np.where(own[:, 1] + own[:, 2] > 0.5, MAT['brass'], MAT['wood'])
        return np.where(own[:, 3] > 0.5, MAT['lens'], m)

    def details(p, n, own):
        # xyz: across the lens (from its centre), w: along the handle
        q = p - G['c']
        return np.stack([q @ out, q @ ax, q @ dn, (p - G['A']) @ ax], 1)

    lo = np.minimum(G['butt'], G['c'] - G['R'] - 0.01) - 0.02
    hi = np.maximum(G['butt'], G['c'] + G['R'] + 0.01) + 0.02
    return Garment('glass', MAT['wood'], 0.0011, lo, hi, field, owners, 2600, tau=0.002, details=details, mats=mats, outline=0.55)


def g_pipe():
    P = PIPE
    stem = stroke(P['stem'], [0.0036, 0.0042, 0.0048, 0.0052])
    bit = ellipsoid(P['stem'][0], (0.0052, 0.003, 0.004))
    shank = stroke(P['shank'] + [P['bowl'] + V(0, -0.006, 0.008)], [0.0068, 0.0074, 0.008])
    c = P['bowl']
    bowl = Prim(lambda p: smin(cyl(c + V(0, 0.002, 0), V(0, 1, 0), P['bowlR'], P['bowlH'] - 0.002, edge=0.004)(p), ellipsoid(c - V(0, P['bowlH'] * 0.6, 0), (P['bowlR'], P['bowlR'] * 0.8, P['bowlR']))(p), 0.008), c - 0.03, c + 0.03)
    hollow = cyl(c + V(0, P['bowlH'], 0), V(0, 1, 0), P['bowlR'] - 0.0035, P['bowlH'] * 0.9, edge=0.002)
    head = rigid('head')

    def field(p):
        d = np.minimum(stem(p), bit(p))
        w = smin(shank(p), bowl(p), 0.006)
        w = smax(w, -hollow(p), 0.0015)
        return np.minimum(d, w)

    owners = [(stem, head), (bit, head), (Prim(lambda p: smax(smin(shank(p), bowl(p), 0.006), -hollow(p), 0.0015), (-0.08, 1.22, -0.21), (0.0, 1.33, -0.12)), head)]

    def mats(p, n, own):
        return np.where(own[:, 2] > 0.5, MAT['wood'], MAT['stem'])

    def details(p, n, own):
        # x: inside the bowl (the char), y: height up the bowl
        inside = (hollow(p) < 0.0012).astype(float)
        return np.stack([inside, p[:, 1] - c[1], np.zeros(len(p)), np.zeros(len(p))], 1)

    return Garment('pipe', MAT['wood'], 0.0009, (-0.07, 1.235, -0.2), (0.0, 1.33, -0.07), field, owners, 2000, tau=0.002, details=details, mats=mats, outline=0.5)


# --------------------------------------------------------------------------------


def _cached(garments):
    """(While working on him: SPECTER_CACHE=<dir> keeps each garment's mesh
    there and uses it again; REBUILD=<names> meshes those afresh.)"""
    cache = os.environ.get('SPECTER_CACHE')
    if not cache:
        return
    os.makedirs(cache, exist_ok=True)
    fresh = set(filter(None, os.environ.get('REBUILD', '').split(',')))
    poly = B.polygonise

    def cached(g):
        if not isinstance(g, Garment):
            return poly(g)
        f = os.path.join(cache, g.name + '.npz')
        if g.name not in fresh and os.path.exists(f):
            z = np.load(f)
            return z['v'], z['n'], z['f']
        v, n, fc = poly(g)
        np.savez(f, v=v, n=n, f=fc)
        return v, n, fc

    B.polygonise = cached


def build():
    t0 = time.time()
    build_rig()
    garments = [g_head(), g_hair(), g_hat(), g_shirt(), g_sleeves(), g_waistcoat(), g_coat(), g_capelet(), g_breeches(), g_arms(), g_legs(), g_glass(), g_pipe()]
    _cached(garments)
    out = OUT
    only = os.environ.get('ONLY')
    if only:
        out = OUT + '-dbg'
        garments = [g for g in garments if g.name in only.split(',')]
    heels = [lst(V(s * FOOT_X, 0.03, 0.045)) for s, _ in SIDES]
    rig = dict(
        hipY=HIP_Y, hipJoint=list(HIP_JOINT), thigh=THIGH, shin=SHIN, toe=list(TOE), chestY=CHEST_Y, headY=HEAD_Y,
        shoulder=list(SHOULDER), upperArm=UPPER_ARM, forearm=FOREARM, armRest=ARM_REST, kneeY=KNEE_Y,
        hair=[dict(name=n, dir=lst(unit(V(*piv) - V(*CRAN[0]))), **k) for n, piv, k in HAIR_BONES],
        cran=[list(CRAN[0]), list(CRAN[1])], nose=list(NOSE), eye=list(EYE), mouth=list(MOUTH),
        # where the pipe's smoke rises from (bind space, on the head)
        pipe=dict(top=lst(PIPE_TOP), bowl=lst(PIPE['bowl'])),
        # the glass: its lens's centre and radius, which way it faces
        glass=dict(c=lst(GLASS['c']), r=GLASS['R'], n=lst(GLASS['dn']), grip=lst(GLASS['A'])),
        # where wisps peel off: his heels (on the feet), the nape of his
        # neck (on the head)
        heels=heels, nape=lst(V(0.0, 1.3, 0.07)),
        capePiv={k: lst(v) for k, v in CAPE_PIV.items()}, tailPiv={k: lst(v) for k, v in TAIL_PIV.items()},
        cuffU=CUFF_U, band=[BAND['bot'], BAND['top']], footX=FOOT_X,
        hat=dict(piv=lst(HAT_PIV), c=lst(HAT_C), top=round(float(from_hat(HAT_C + V(0, HAT_RAD[1] + 0.016, 0))[1]), 4)),
    )
    B.export(garments, out, MAT, rig, 'specter', 'specter.py')
    print(f'specter: {time.time() - t0:.1f}s')


if __name__ == '__main__':
    build()
