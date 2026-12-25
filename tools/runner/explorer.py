#!/usr/bin/env python3
"""Sculpt the explorer and write assets/explorer/runner.json + runner.bin.

The second runner, sculpted the same way as the wayfarer (build.py: every
garment one signed-distance field of volumes blended smoothly into each other,
polygonised, skinned by which volume owns each point, linework drawn by the
game's character shader) and with the same kit - this script borrows build.py's
primitives, meshing, skinning and export - to her own reference sheet
(tools/characters/explorer-sheet.jpg): a slender, athletic girl with huge
green eyes; long vermilion hair, half of it combed up to a topknot at the back
of the crown and the rest falling to the shoulder blades (that part is
simulated in the game - src/game/explorer.js - so only the hair that's up, the
fringe, the locks framing the face and a close cap are sculpted here); a loose
rose sweater, sloping off narrow shoulders, with a peach band across the chest
and its sleeves shoved up past the elbows over a peach tee; charcoal shorts;
long slim legs, a plaster on her right knee; pink socks slouched over slim
cream-and-grey trainers (shoes.py); a small grey backpack, its straps over the shoulders and a bottle
pocket on the side; and her green sketchbook in her right hand.

Run from the repository root:

    pip install numpy scipy scikit-image fast-simplification
    python3 tools/runner/explorer.py

Coordinates are the game's: meters, y up, the runner facing -z.
"""

import math
import os
import sys
import time

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
import build as B  # noqa: E402
import hands  # noqa: E402
from build import creases, pipes, tilted_torus, V, smin, smax, smooth, clamp, ellipsoid, round_cone, stroke, round_box, torus_y, Prim, rot_x, rot_y, rot_z, Garment, rigid, by_y, by_axis, along  # noqa: E402

OUT = os.path.join(os.path.dirname(__file__), '..', '..', 'assets', 'explorer')
SIDES = [(-1, 'L'), (1, 'R')]

# --------------------------------------------------------------------------------
# rig: the game's skeleton (the bones the game drives are named as the
# wayfarer's), proportioned to her sheet: slender, narrow in the shoulder, her
# crown at 1.5 m (the topknot rises over it), the knee at 0.43 m, the hips high on long
# legs. The arms are bound a little out so the sleeves are modelled clear of
# the sweater.
# --------------------------------------------------------------------------------

HIP_Y = 0.725
HIP_JOINT = (0.066, 0.69)
THIGH = 0.255
SHIN = 0.32
TOE = (0.066, 0.108)
CHEST_Y = 0.955
SHOULDER = (0.098, 1.036)
UPPER_ARM = 0.2
FOREARM = 0.168
ARM_REST = 0.4
NECK_Y = 1.085
HEAD_Y = 1.2
KNEE_Y = HIP_JOINT[1] - THIGH

# the head (cranium centre, radii); the hair cap lies over it
CRAN = ((0, 1.372, 0.014), (0.118, 0.124, 0.118))
HAIR_THICK = 0.006  # how far off the skull the simulated hair starts, under the sculpted hair

# The head and hair are sculpted in their own space, at the size they were
# first drawn, and set on the neck a little smaller: about five and a half
# heads tall, as on her sheet.
HEAD_S = 0.92
HEAD = B.HeadSpace(HEAD_S, (0, HEAD_Y, 0), (0, HEAD_Y - 0.012, 0))
to_head, from_head = HEAD.to, HEAD.place

# the backpack: body centre, half extents; the lid on top hinges at its back
PACK = dict(c=(0.0, 0.884, 0.146), half=(0.1, 0.13, 0.05), r=0.034)
PACK_PIVOT = (0.0, 1.02, 0.1)  # where the straps meet the pack: it bounces about here
LID_PIVOT = (0.0, 0.997, 0.191)  # the lid's hinge, at the top of the pack's back

# springy hair: [bone, pivot (body space), parent] and how it swings in the
# game (stiffness Hz, damping, push, limit)
HAIR_BONES = [
    ('bun', from_head((0.0, 1.478, 0.078)), dict(f=2.3, z=0.13, k=1.7, lim=0.55)),
    ('fringe', from_head((0.0, 1.44, -0.07)), dict(f=3.8, z=0.22, k=0.55, lim=0.22)),
    ('lockL', from_head((-0.115, 1.3, 0.045)), dict(f=2.7, z=0.16, k=1.35, lim=0.5)),
    ('lockR', from_head((0.115, 1.3, 0.045)), dict(f=2.7, z=0.16, k=1.35, lim=0.5)),
]

bone = B.bone
BONES, IDX = B.BONES, B.IDX


def build_rig():
    bone('body', None, (0, 0, 0))
    bone('hips', 'body', (0, HIP_Y, 0))
    bone('spine', 'hips', (0, 0.08, 0))
    bone('chest', 'spine', (0, CHEST_Y - HIP_Y - 0.08, 0))
    bone('neck', 'chest', (0, NECK_Y - CHEST_Y, 0))
    bone('head', 'neck', (0, HEAD_Y - NECK_Y, 0))
    for name, piv, _ in HAIR_BONES:
        bone(name, 'head', V(*piv) - V(0, HEAD_Y, 0))
    for s, L in SIDES:
        bone('clav' + L, 'chest', (s * 0.045, SHOULDER[1] - CHEST_Y, 0))
        bone('arm' + L, 'clav' + L, (s * (SHOULDER[0] - 0.045), 0, 0), (0, 0, 1), s * ARM_REST)
        bone('fore' + L, 'arm' + L, (0, -UPPER_ARM, 0))
        bone('hand' + L, 'fore' + L, (0, -FOREARM, 0))
        bone('thigh' + L, 'hips', (s * HIP_JOINT[0], HIP_JOINT[1] - HIP_Y, 0))
        bone('shin' + L, 'thigh' + L, (0, -THIGH, 0))
        bone('foot' + L, 'shin' + L, (0, -SHIN, 0))
        bone('toe' + L, 'foot' + L, (0, -TOE[0], -TOE[1]))
    bone('pack', 'chest', V(*PACK_PIVOT) - V(0, CHEST_Y, 0))
    bone('packLid', 'pack', V(*LID_PIVOT) - V(*PACK_PIVOT))
    bone('sim', None, (0, 0, 0))
    for H in make_hands().values():
        H.add_bones()


# Her hands (tools/runner/hands.py): small, slender. The left hangs relaxed;
# the right holds her sketchbook by its top outer corner - turned palm
# forward behind it, the fingers laid down its back cover and the thumb
# round its outer edge onto the front.
HAND_SIZE = 0.124
HANDS = {}
BOOK_GRIP = dict(
    fingers=[(0.05, 0.03, 0.05, 0.04), (0.01, 0.02, 0.04, 0.04), (-0.03, 0.03, 0.05, 0.05), (-0.05, 0.05, 0.06, 0.06)],
    thumb=(1.05, 0.35, 0.35, 0.3),
)


def book_grip():
    """Her right hand's bind shape: the fingers down the back cover, and the
    thumb found round the outer edge to lie on the front, near the corner."""
    S, E, W, dn, out = arm_frame(1)
    fw = V(0, 0, -1)
    c, R = book_frame()
    h = BOOK['half']
    args = (1, 'R', W, dn, -fw, out, HAND_SIZE)
    # (the front cover, a little in from the outer edge and down from the top)
    target = c + R @ V(-h[0] + 0.009, -h[1] + 0.045, h[2] + 0.005)

    def inside(p):
        q = (p - c) @ R
        return np.min(np.stack([h[0] - np.abs(q[:, 0]), h[1] - np.abs(q[:, 1]), h[2] - np.abs(q[:, 2])], 1), 1)

    return hands.clasp(args, BOOK_GRIP, inside, target, slim=0.95, wrist=1.25)


def make_hands():
    fw = V(0, 0, -1)
    for s, L in SIDES:
        S, E, W, dn, out = arm_frame(s)
        if s > 0:
            pose = book_grip()
            print('  book grip thumb', [round(x, 2) for x in pose['thumb']])
            HANDS[L] = hands.Hand(s, L, W, dn, -fw, out, HAND_SIZE, pose=pose, slim=0.95, wrist=1.25)
        else:
            HANDS[L] = hands.Hand(s, L, W, dn, out, fw, HAND_SIZE, slim=0.95, wrist=1.25)
    return HANDS


def arm_frame(s):
    d = V(s * math.sin(ARM_REST), -math.cos(ARM_REST), 0)
    S = V(s * SHOULDER[0], SHOULDER[1], 0)
    E = S + UPPER_ARM * d
    W = E + FOREARM * d
    out = V(s * math.cos(ARM_REST), math.sin(ARM_REST), 0)
    return S, E, W, d, out


MAT = dict(face=1, hair=2, sweater=3, tee=4, shorts=5, leg=6, shoe=7, hand=8, pack=9, hairSheet=10, book=11, strap=12)

# --------------------------------------------------------------------------------
# head and hair
# --------------------------------------------------------------------------------


def head_prims():
    # big and round: a high, full cranium over a small, soft-jawed face with
    # round cheeks and a little pointed chin; the eyes sit low (a child's)
    cran = ellipsoid(*CRAN)
    face = ellipsoid((0, 1.29, -0.03), (0.098, 0.094, 0.086))
    cheeks = [ellipsoid((s * 0.057, 1.247, -0.052), (0.048, 0.042, 0.042)) for s, _ in SIDES]
    jaw = ellipsoid((0, 1.232, -0.022), (0.078, 0.05, 0.068))
    chin = ellipsoid((0, 1.192, -0.056), (0.032, 0.022, 0.026))
    return cran, face, cheeks, jaw, chin


def skull(p):
    cran, face, cheeks, jaw, chin = head_prims()
    d = smin(cran(p), face(p), 0.05)
    for c in cheeks:
        d = smin(d, c(p), 0.035)
    d = smin(d, jaw(p), 0.04)
    return smin(d, chin(p), 0.03)


def g_head():
    cran, face, cheeks, jaw, chin = head_prims()
    # (a little turned-up nose)
    nose = stroke([(0, 1.262, -0.1), (0, 1.247, -0.114), (0, 1.243, -0.1185)], [0.007, 0.0085, 0.0095])
    ears = [ellipsoid((s * 0.119, 1.266, 0.016), (0.0145, 0.031, 0.022), rot_y(s * 0.5) @ rot_x(-0.12)) for s, _ in SIDES]
    dish = [ellipsoid((s * 0.13, 1.268, 0.007), (0.009, 0.02, 0.0125), rot_y(s * 0.5) @ rot_x(-0.12)) for s, _ in SIDES]
    neck = round_cone(to_head(V(0, 1.03, 0.013)), (0.0, 1.235, 0.004), 0.0305 / HEAD_S, 0.0275 / HEAD_S)

    def field(p):
        d = skull(p)
        # (blended softly, and a finer ink line round the face, as the
        # others have: a crisp little bump catches the ink as a V round it)
        d = smin(d, nose(p), 0.016)
        for e in ears:
            d = smin(d, e(p), 0.007)
        for e in dish:
            d = smax(d, -e(p), 0.005)
        return smin(d, neck(p), 0.03)

    head = rigid('head')
    owners = [(cran, head), (face, head), (jaw, head), (chin, head), (nose, head)] + [(c, head) for c in cheeks] + [(e, head) for e in ears]
    owners.append((neck, by_y([(1.09, 'chest'), (1.13, 'neck'), (1.2, 'head')])))

    def details(p, n, own):
        return np.concatenate([p, np.zeros((len(p), 1))], 1)

    return HEAD.garment(Garment('head', MAT['face'], 0.0017, (-0.15, 0.98, -0.14), (0.15, 1.51, 0.15), field, owners, 5200, details=details, outline=0.6))


def on_cran(theta, elev, lift=0.0):
    """A point on the cranium at azimuth theta (0 = front, + toward her
    right) and elevation elev, lifted off it along its normal."""
    c, r = V(*CRAN[0]), V(*CRAN[1])
    u = V(math.sin(theta) * math.cos(elev), math.sin(elev), -math.cos(theta) * math.cos(elev))
    p0 = c + r * u
    n = u / r ** 2
    n /= np.linalg.norm(n)
    return p0 + n * lift, n


def unit3(v):
    return v / max(np.linalg.norm(v), 1e-9)


def lock(ctrl, radii, flat=0.5, n=9):
    """A lock of hair along a smooth curve through ctrl (head space): a flat,
    tapering ribbon lying against the head - and, where it falls past it,
    against the neck."""
    pts, r = B.curve(ctrl, n, radii)
    c = V(*CRAN[0])
    ups = [unit3(p - V(0, min(p[1], c[1]), c[2])) for p in pts]
    return B.ribbon(pts, np.maximum(r, 0.0026), ups, flat)


def comb(s0, s1, tip, r0, lift=0.02, bow=0.0, flat=0.5):
    """A lock combed over the head: from (theta, elevation) s0 on the cranium
    round to s1, then falling free to the point tip; bow: how far it swings
    out from the head on the way."""
    pts = []
    for t in (0.0, 0.3, 0.6, 0.9):
        q, n = on_cran(s0[0] + (s1[0] - s0[0]) * t, s0[1] + (s1[1] - s0[1]) * t, 0.006 + (lift - 0.006) * t ** 0.8)
        pts.append(q)
    e = V(*tip)
    m = 0.42 * pts[-1] + 0.58 * e
    pts += [m + bow * unit3(V(m[0], 0, m[2] - CRAN[0][2])), e]
    return lock(pts, [r0 * k for k in (0.4, 0.75, 1.0, 1.0, 0.66, 0.1)], flat, 11)


# her hair is parted a little to her right (theta, elevation)
PART = (0.24, 0.98)


def fringe_locks():
    """The fringe's locks (a garment of their own: see g_fringe): swept away
    either side of the parting over her forehead, broad and flat, each drawn
    to a point - short over her brows, longer past her eyes, one in front of
    each ear, and the outermost flicking out at the temple."""
    x0, e0 = PART
    return [
        # across to her left
        comb((x0 - 0.03, e0 - 0.03), (-0.2, 0.54), (-0.036, 1.346, -0.133), 0.0185),
        comb((x0 - 0.05, e0 + 0.03), (-0.5, 0.52), (-0.082, 1.314, -0.12), 0.0285),
        comb((x0 - 0.12, e0 + 0.1), (-0.86, 0.45), (-0.119, 1.266, -0.086), 0.0305),
        comb((x0 - 0.3, e0 + 0.16), (-1.12, 0.3), (-0.121, 1.216, -0.058), 0.024),
        comb((x0 - 0.6, e0 + 0.18), (-1.34, 0.26), (-0.163, 1.292, -0.03), 0.02),
        # and to her right
        comb((x0 + 0.04, e0 - 0.02), (0.58, 0.54), (0.079, 1.326, -0.121), 0.0235),
        comb((x0 + 0.08, e0 + 0.06), (0.9, 0.47), (0.12, 1.27, -0.085), 0.03),
        comb((x0 + 0.18, e0 + 0.12), (1.14, 0.3), (0.121, 1.212, -0.056), 0.024),
        comb((x0 + 0.4, e0 + 0.15), (1.36, 0.27), (0.166, 1.3, -0.026), 0.02),
    ]


# the knot: high on the back of her crown
BUN = V(0.004, 1.535, 0.106)
SWEPT = 15  # how many locks the hair drawn back into it lies in


def swept(p):
    """Where points lie on the hair drawn back to the knot: the angle round
    it (0 straight down the back of her head, +-pi toward the forehead), how
    far from it round the head (radians), and which of the locks, counted as
    a number that passes a whole one at each parting."""
    c = V(*CRAN[0])
    a = unit3(BUN - c)
    e1 = V(1, 0, 0) - a * a[0]
    e1 = unit3(e1)
    e2 = np.cross(a, e1)
    e2 = e2 * (-1 if e2[1] > 0 else 1)
    q = p - c
    q = q / np.maximum(np.linalg.norm(q, axis=1), 1e-9)[:, None]
    phi = np.arctan2(q @ e1, q @ e2)
    ang = np.arccos(np.clip(q @ a, -1, 1))
    k = phi / (2 * math.pi) * SWEPT + 0.5 + 0.3 * np.sin(phi * 3 + 1.0) + 0.16 * np.sin(phi * 5 + 0.4) + 0.12 * np.sin(ang * 3.1 + phi * 2)
    return phi, ang, k


def g_hair():
    """The sculpted part of her hair. Half of it is drawn up: a smooth, full
    layer over the crown, combed back from the parting and the temples to the
    knot in broad locks, its lower edge lying over the long hair (simulated in
    the game, it grows from under that edge); beneath it a close cap down to
    the nape. Two hanks fall from behind her ears in front of her shoulders.
    The knot is a few fat coils wound round each other, its loose ends
    springing up out of it. (The fringe is a garment of its own: g_fringe.)"""

    around = lambda p: np.abs(np.arctan2(p[:, 0], -(p[:, 2] - 0.014)))

    def under(p):
        # (the close cap: the forehead and temples are the upper layer's)
        edge = np.interp(around(p), [0, 0.6, 1.0, 1.25, 1.45, 1.75, 2.2, 2.7, math.pi], [1.47, 1.45, 1.37, 1.33, 1.32, 1.29, 1.22, 1.18, 1.17])
        return smax(skull(p) - 0.007, edge - p[:, 1], 0.01)

    def upper(p):
        phi, ang, k = swept(p)
        th = around(p)
        part = pipes(k, 0.5)
        edge = np.interp(th, [0, 0.6, 1.0, 1.25, 1.45, 1.75, 2.05, 2.5, math.pi], [1.405, 1.39, 1.352, 1.318, 1.302, 1.298, 1.278, 1.27, 1.268])
        # (opening upward in a V at the parting)
        off = np.abs(np.arctan2(p[:, 0], -(p[:, 2] - 0.014)) - PART[0])
        edge = edge + 0.055 * np.maximum(1 - off / 0.34, 0)
        # (each lock's end hangs a little below the partings between)
        edge = edge + 0.034 * (part - 0.4) * smooth(1.55, 2.1, th)
        # (behind, it doesn't follow the skull in under itself but hangs
        # straight, over the roots of the long hair)
        back = smooth(1.75, 2.15, th)
        q = p.copy()
        q[:, 1] += back * np.maximum(1.352 - p[:, 1], 0)
        thick = 0.0125 + 0.0115 * np.maximum(smooth(1.31, 1.42, p[:, 1]), back)
        # (its ends stand off the long hair they lie over, so there's an edge
        # there and a shade under it, not a seam)
        thick = thick + 0.011 * back * smooth(1.345, 1.285, p[:, 1])
        d = skull(q) - thick + 0.0052 * part * smooth(0.22, 0.5, ang) * smooth(0.0, 0.5, th)
        return smax(d, edge - p[:, 1], 0.014)

    lo, hi = (-0.16, 1.14, -0.16), (0.16, 1.54, 0.18)
    lower, cap = Prim(under, lo, hi), Prim(upper, lo, hi)
    hanks = {}
    for s, L in SIDES:
        x = lambda q: V(s * q[0], q[1], q[2])
        hanks[L] = [
            lock([x((0.098, 1.325, 0.056)), x((0.1245, 1.255, 0.054)), x((0.133, 1.19, 0.034)), x((0.129, 1.125, -0.004)), x((0.12, 1.055 if s < 0 else 1.07, -0.05))], [0.016, 0.026, 0.0285, 0.0205, 0.0008], 0.5),
            lock([x((0.094, 1.318, 0.072)), x((0.128, 1.24, 0.076)), x((0.145, 1.18, 0.06)), x((0.15, 1.13, 0.036)), x((0.168, 1.085 if s < 0 else 1.097, 0.012))], [0.014, 0.023, 0.024, 0.0165, 0.0008], 0.5),
            lock([x((0.1, 1.3, 0.044)), x((0.113, 1.24, 0.036)), x((0.116, 1.19, 0.01)), x((0.107, 1.14, -0.026)), x((0.094, 1.09 if s < 0 else 1.1, -0.054))], [0.012, 0.018, 0.0195, 0.0145, 0.0008], 0.5),
        ]

    # the knot (its own axis: out from the head and up): a round ball of hair,
    # one thick hank wound up over it from its foot to its crown and a second
    # tucked across the other way, with a tuft of short ends springing out of
    # the top, each curling its own way
    c = V(*CRAN[0])
    ax = unit3(unit3(BUN - c) + V(0, 0.55, 0))
    sx = V(1, 0, 0)
    sz = unit3(np.cross(sx, ax))
    core = ellipsoid(BUN, (0.046, 0.043, 0.046))
    foot = BUN - 0.05 * unit3(BUN - c)
    tie = torus_axis(foot + 0.01 * unit3(BUN - c), unit3(BUN - c), 0.027, 0.0095)
    coils = []
    for a0, turn, rise, tx, tz, R0, r in [(2.2, 7.4, (-0.62, 1.12), 0.0, 0.0, 0.041, 0.0205), (5.4, 3.6, (-0.2, 0.5), 1.15, 0.35, 0.041, 0.0175)]:
        # (over a ball, from one latitude to another; tipped about sx and sz)
        up = unit3(ax + tx * sz + tz * sx)
        u1 = unit3(sx - up * (sx @ up))
        u2 = np.cross(up, u1)
        ps = []
        for t in np.linspace(0, 1, 12):
            la, a_ = rise[0] + (rise[1] - rise[0]) * t, a0 + turn * t
            ps.append(BUN + R0 * (math.cos(la) * (math.cos(a_) * u1 + math.sin(a_) * u2) + math.sin(la) * up))
        p_, r_ = B.curve(ps, 30, [r * k for k in (0.3, 0.7, 0.9, 1.0, 1.05, 1.05, 1.05, 1.0, 0.95, 0.85, 0.7, 0.4)])
        coils.append(B.ribbon(p_, np.maximum(r_, 0.004), [unit3(q - BUN) for q in p_], 0.62))
    ends = []
    for a, out, ln, bend, r in [(0.15, 0.95, 0.082, 0.9, 0.0135), (1.2, 0.5, 0.1, -0.8, 0.0145), (2.35, 0.75, 0.084, 0.9, 0.013), (3.7, 0.3, 0.092, -0.9, 0.0135), (5.1, 0.9, 0.074, 0.8, 0.0115)]:
        d = unit3(ax + out * (math.cos(a) * sx + math.sin(a) * sz))
        sd = unit3(-math.sin(a) * sx + math.cos(a) * sz) * bend
        b = BUN + 0.016 * ax + 0.012 * d
        ps = [b, b + d * ln * 0.36 - sd * 0.004, b + d * ln * 0.66 + sd * 0.002, b + d * ln * 0.88 + sd * 0.014, b + d * ln + sd * 0.034]
        p_, r_ = B.curve(ps, 16, [r * k for k in (1.0, 1.0, 0.78, 0.45, 0.13)])
        ends.append(B.ribbon(p_, r_, [unit3(np.cross(d, sd))] * len(p_), 0.8))
    bun = coils + ends
    def field(p):
        d = np.minimum(lower(p), cap(p))
        k = smin(core(p), tie(p), 0.004)
        for q in bun:
            k = smin(k, q(p), 0.0025)
        d = smin(d, k, 0.007)
        for h in hanks.values():
            m = h[0](p)
            for q in h[1:]:
                m = smin(m, q(p), 0.012)
            d = smin(d, m, 0.004)
        return d

    head = rigid('head')
    knot = by_y([(from_head((0, 1.482, 0))[1], 'head'), (from_head((0, 1.505, 0))[1], 'bun')])
    fall = lambda L: by_y([(from_head((0, 1.21, 0))[1], 'lock' + L), (from_head((0, 1.3, 0))[1], 'head')])
    locks = [core_axis(core)] + bun + hanks['L'] + hanks['R']
    owners = [(lower, head), (cap, head), (tie, knot), (core, knot)] + [(q, knot) for q in bun]
    owners += [(q, fall('L')) for q in hanks['L']] + [(q, fall('R')) for q in hanks['R']]
    strands = B.hair_details(locks, 3, CRAN[0], 0.118)

    def details(p, n, own):
        out = strands(p, n, own)
        # the layer drawn back to the knot: combed round to it, every lock of
        # it a tone of its own; its sheen a ring round the crown (see m == 2
        # in FS_CHAR: z)
        on = own[:, 1] > 0.5
        phi, ang, k = swept(p[on])
        out[on, 0] = phi * 0.118 * np.sin(np.clip(ang, 0.25, 1.57))
        out[on, 1] = -ang * 0.118
        out[on, 2] = 0.46 + 0.3 * smooth(0.0, 0.3, np.abs(ang - 0.92))
        out[on, 3] = (np.floor(k) * 0.618034) % 1
        return out

    return HEAD.garment(Garment('hair', MAT['hair'], 0.0021, (-0.2, 1.03, -0.17), (0.2, 1.68, 0.24), field, owners, 7600, tau=0.005, details=details, outline=0.62))


def core_axis(ball):
    """(the ball inside the knot, its strands drawn round it as the coils'
    are)"""
    ball.pts, ball.radii = np.array([BUN - V(0.02, 0, 0), BUN + V(0.02, 0, 0)]), [0.04]
    return ball


def g_fringe():
    """The fringe on its own, rooted under the hair over her crown: drawn with
    a finer ink line than the rest of it, so its points lie light over her
    forehead rather than scratching dark lines down it."""
    fringe = fringe_locks()

    def field(p):
        d = np.full(len(p), 1.0)
        for q in fringe:
            d = smin(d, q(p), 0.003)
        return d

    strands = B.hair_details(fringe, 0, CRAN[0], 0.118)

    def details(p, n, own):
        # (they start under the rest of it, so they're no darker at their
        # roots than it is: see lockHair, z)
        out = strands(p, n, own)
        out[:, 2] = 0.36 + 0.64 * out[:, 2]
        return out

    by = by_y([(from_head((0, 1.31, 0))[1], 'fringe'), (from_head((0, 1.42, 0))[1], 'head')])
    owners = [(q, by) for q in fringe]
    return HEAD.garment(Garment('fringe', MAT['hair'], 0.0017, (-0.19, 1.19, -0.17), (0.19, 1.58, 0.1), field, owners, 2600, tau=0.005, details=details, outline=0.5))


# --------------------------------------------------------------------------------
# the sweater, tee and shorts
# --------------------------------------------------------------------------------

SWEATER = dict(
    chest=((0, 0.968, 0.006), (0.098, 0.125, 0.07)),
    yoke=((0, 1.04, 0.007), (0.084, 0.044, 0.055)),
    belly=((0, 0.862, 0.004), (0.116, 0.1, 0.086)),
    hem=0.788,
    cap=0.0385,
)
BUNCH_U = 0.262  # how far down the arm the shoved-up sleeves bunch (past the elbow)
STRIPE = (0.9, 0.948)  # the peach band across the chest (rest heights)


def sweater_prims():
    S_ = SWEATER
    chest = ellipsoid(*S_['chest'])
    yoke = ellipsoid(*S_['yoke'])
    belly = ellipsoid(*S_['belly'])
    sleeves = []
    for S, E, W, d, out in [arm_frame(s) for s, _ in SIDES]:
        side = 1 if S[0] > 0 else -1
        B0 = S + BUNCH_U * d
        sleeves.append(dict(
            S=S, d=d, out=out,
            cap=ellipsoid(S + 0.012 * d - 0.004 * out, (S_['cap'], S_['cap'], S_['cap'] * 0.98)),
            # (the slope of her shoulder, from her neck out to its point)
            slope=round_cone((side * 0.03, 1.056, 0.008), S + V(-side * 0.012, 0.004, 0.003), 0.031, 0.033),
            # slim down the upper arm, fuller where it's shoved up
            upper=round_cone(S + 0.01 * d, E - 0.012 * d, 0.0365, 0.043),
            lower=round_cone(E - 0.012 * d, B0 - 0.018 * d, 0.043, 0.046),
            # the bunched cuff: rolls of knit round the forearm
            rolls=[torus_axis(B0 - 0.024 * d, unit3(d + 0.2 * out), 0.036, 0.0135), torus_axis(B0 - 0.002 * d, unit3(d - 0.16 * out), 0.034, 0.0125), torus_axis(B0 + 0.015 * d, unit3(d + 0.06 * out), 0.029, 0.0095)],
        ))
    return chest, yoke, belly, sleeves


def torus_axis(c, axis, R, r):
    """A ring of radius R (tube r) round an axis through c."""
    c = V(*c)
    a = V(*axis) / np.linalg.norm(axis)

    def fn(p):
        q = p - c
        h = q @ a
        rho = np.sqrt(np.maximum((q * q).sum(-1) - h * h, 0))
        return np.sqrt((rho - R) ** 2 + h * h) - r

    m = R + r
    return Prim(fn, c - m, c + m)


def sweater_body(p, prims):
    chest, yoke, belly, sleeves = prims
    t = smin(belly(p), chest(p), 0.08)
    t = smin(t, yoke(p), 0.05)
    for sl in sleeves:
        t = smin(t, sl['slope'](p), 0.025)
        t = smin(t, sl['cap'](p), 0.03)
    return t


def sweater_smooth(p, prims):
    t = sweater_body(p, prims)
    for sl in prims[3]:
        t = smin(t, smin(sl['upper'](p), sl['lower'](p), 0.02), 0.03)
    return t


def g_sweater():
    prims = sweater_prims()
    chest, yoke, belly, sleeves = prims
    collar = torus_axis((0, NECK_Y - 0.002, 0.007), (0, 1, 0.2), 0.0425, 0.0095)
    neckhole = round_cone((0, 1.05, 0.009), (0, 1.2, 0.007), 0.0355, 0.0355)
    hemband = torus_y((0, SWEATER['hem'] + 0.012, 0.004), 0.103, 0.0135, 0.76)

    def field(p):
        y = p[:, 1]
        t = sweater_body(p, prims)
        # a loose, slouchy knit: soft ripples where it gathers over the belly
        t = t + 0.0052 * creases(p, (15, 6, 15), 3) * smooth(1.03, 0.9, y)
        t = t + 0.0022 * np.sin(np.arctan2(p[:, 0], p[:, 2]) * 9 + 1.2 * np.sin(y * 24)) * smooth(0.88, 0.82, y) * smooth(0.79, 0.805, y)
        t = smin(t, hemband(p), 0.02)
        t = smax(t, SWEATER['hem'] - y, 0.012)
        t = smin(t, collar(p), 0.014)
        t = smax(t, -neckhole(p), 0.008)
        for sl in sleeves:
            s = smin(sl['upper'](p), sl['lower'](p), 0.02)
            # soft folds where the sleeve is shoved up
            u = (p - sl['S']) @ sl['d']
            s = s + 0.006 * creases(p + 0.4 * sl['d'], (13, 21, 13), 13, width=0.6, lean=0.9) * smooth(0.07, 0.16, u)
            for r in sl['rolls']:
                s = smin(s, r(p), 0.006)
            t = smin(t, s, 0.03)
        return t

    torso_w = by_y([(0.8, 'hips'), (0.88, 'spine'), (0.95, 'spine'), (1.02, 'chest')])
    owners = [(belly, torso_w), (chest, torso_w), (yoke, torso_w), (hemband, torso_w), (collar, by_y([(1.09, 'chest'), (1.12, 'neck')]))]
    n_torso = len(owners)
    for sl, (s, L) in zip(sleeves, SIDES):
        w = by_axis(sl['S'], sl['d'], [(-0.02, 'clav' + L), (0.08, 'arm' + L), (0.17, 'arm' + L), (0.215, 'fore' + L)])
        owners += [(sl['cap'], w), (sl['upper'], w), (sl['lower'], w)] + [(r, rigid('fore' + L)) for r in sl['rolls']]
    arms = [arm_frame(s) for s, _ in SIDES]

    def details(p, n, own):
        torso = own[:, :n_torso].sum(1)
        S = np.where(p[:, :1] < 0, arms[0][0], arms[1][0])
        d = np.where(p[:, :1] < 0, arms[0][3], arms[1][3])
        u = ((p - S) * d).sum(1)
        rib = own[:, 3] + own[:, 4]  # the hem band and the collar
        return np.stack([rib, np.zeros(len(p)), torso, u], 1)

    g = Garment('sweater', MAT['sweater'], 0.0036, (-0.38, 0.75, -0.14), (0.38, 1.13, 0.14), field, owners, 6000, tau=0.014, details=details, outline=0.75)

    def loose(p, n, own):
        d = details(p, n, own)
        return d[:, 2] * 0.55 * smooth(0.9, SWEATER['hem'], p[:, 1]) + (1 - d[:, 2]) * 0.6 * smooth(0.05, 0.2, d[:, 3])

    g.loose = loose
    return g


def g_tee():
    # only the tee's hem shows, under the sweater's
    hem = Prim(lambda p: smax(smax(ellipsoid((0, 0.757, 0.004), (0.1145, 0.075, 0.0895)).fn(p) + 0.003 * np.sin(np.arctan2(p[:, 0], p[:, 2]) * 8), 0.752 + 0.012 * p[:, 0] / 0.13 - p[:, 1], 0.006), p[:, 1] - 0.808, 0.006),
               (-0.14, 0.73, -0.11), (0.14, 0.84, 0.12))
    # (carried by the same bones as the sweater over it, so it never comes
    # out through it as she bends)
    owners = [(hem, by_y([(0.8, 'hips'), (0.88, 'spine')]))]
    return Garment('tee', MAT['tee'], 0.0035, (-0.15, 0.72, -0.12), (0.15, 0.86, 0.13), hem, owners, 700, tau=0.01, outline=0.6)


SHORTS_HEM = 0.598


def g_shorts():
    pelvis = ellipsoid((0, 0.745, 0.007), (0.109, 0.1, 0.085))
    legs = [round_cone((s * 0.064, 0.7, 0.004), (s * 0.0745, SHORTS_HEM - 0.03, 0.006), 0.0585, 0.0645) for s, _ in SIDES]
    holes = [round_cone((s * 0.071, 0.67, 0.006), (s * 0.074, 0.53, 0.007), 0.045, 0.0515) for s, _ in SIDES]

    def inseam(p):
        x, y = p[:, 0], p[:, 1]
        return np.maximum(np.abs(x) - (0.003 + np.maximum(0, 0.67 - y) * 0.3), y - 0.67)

    def field(p):
        d = pelvis(p)
        for q in legs:
            d = smin(d, q(p), 0.035)
        d = smax(d, -inseam(p), 0.01)
        d = d + 0.0038 * creases(p, (17, 7, 17), 23) * smooth(0.8, 0.72, p[:, 1]) * smooth(0.605, 0.63, p[:, 1])
        d = smax(d, SHORTS_HEM - p[:, 1], 0.008)
        for q in holes:
            d = smax(d, -q(p), 0.007)
        return d

    owners = [(pelvis, rigid('hips'))] + [(q, by_y([(0.64, 'thigh' + L), (0.71, 'hips')])) for q, (s, L) in zip(legs, SIDES)]
    g = Garment('shorts', MAT['shorts'], 0.0032, (-0.17, 0.55, -0.12), (0.17, 0.86, 0.13), field, owners, 2200, tau=0.016, outline=0.7)
    g.loose = lambda p, n, own: 0.6 * smooth(0.71, SHORTS_HEM, p[:, 1])
    return g


# --------------------------------------------------------------------------------
# legs, socks, shoes, hands
# --------------------------------------------------------------------------------

SOCK_TOP = 0.226
SHOE_X = 0.0735


def g_legs():
    prims, owners = [], []
    kn = KNEE_Y
    for s, L in SIDES:
        x = s * HIP_JOINT[0]
        w = by_y([(0.11, 'foot' + L), (0.15, 'shin' + L), (kn - 0.03, 'shin' + L), (kn + 0.025, 'thigh' + L)])
        # long, slender and nearly straight, as on her sheet: the thigh
        # narrowing into the knee, a slight calf behind, a fine ankle
        leg = B.limb([(y, r, x + s * dx, z) for y, r, dx, z in [
            (0.665, 0.037, 0.001, 0.004), (0.62, 0.038, 0.001, 0.003), (0.52, 0.0318, 0.002, -0.001), (kn, 0.0272, 0.003, -0.003), (0.385, 0.0262, 0.0035, 0.003),
            (0.33, 0.0268, 0.0045, 0.0075), (0.27, 0.0245, 0.005, 0.0075), (0.2, 0.0202, 0.006, 0.004), (0.12, 0.019, 0.0065, 0.002)]])
        knee = ellipsoid((x + s * 0.003, kn + 0.002, -0.0175), (0.0165, 0.021, 0.0135))
        # the slouched sock: a loose tube round the ankle, scrunched down in
        # two or three soft rolls, leaning over one another
        sock = B.limb([(y, r, x + s * 0.006, z) for y, r, z in [(0.09, 0.03, 0.004), (0.15, 0.0345, 0.004), (0.185, 0.0345, 0.005), (SOCK_TOP - 0.01, 0.0315, 0.006), (SOCK_TOP, 0.028, 0.006)]])
        prims.append((leg, knee, sock, x + s * 0.006))
        owners += [(q, w) for q in (leg, knee, sock)]

    def field(p):
        out = np.full(len(p), 1.0)
        for leg, knee, sock, x in prims:
            d = smin(leg(p), knee(p), 0.016)
            a = np.arctan2(p[:, 0] - x, p[:, 2] - 0.005)
            y = p[:, 1] + 0.005 * np.sin(a + 0.8) + 0.0025 * np.sin(2 * a)
            roll = np.sqrt(np.abs(np.sin(math.pi * (y - 0.147) / 0.0262)) + 0.02)
            k = sock(p) + 0.0052 * (1 - roll) * smooth(0.13, 0.15, y)
            k = smax(k, p[:, 1] - SOCK_TOP - 0.0025 * np.sin(a + 0.8), 0.006)
            out = np.minimum(out, smin(d, k, 0.0025))
        return out

    g = Garment('legs', MAT['leg'], 0.003, (-0.14, 0.04, -0.075), (0.14, 0.79, 0.075), field, owners, 3000, tau=0.012, outline=0.62)
    return g


# Her trainers, as on her sheet: chunky white trail shoes, a grey guard low
# round the toe and another sweeping up over the heel, a thick pale sole cut
# away in a notch under the arch, on a thin dark tread; grey laces in a bow.
def guard_toe(z):
    """How high the toe's guard stands: over the front of the toe, and down
    along the sides to nothing at the ball of the foot."""
    return np.interp(z, [-0.19, -0.165, -0.14, -0.11, -0.075, -0.045], [0.1, 0.098, 0.085, 0.069, 0.055, 0.044])


def guard_heel(z):
    """The heel's: low where it starts, sweeping up the back of the ankle."""
    return np.interp(z, [-0.052, -0.02, 0.012, 0.036, 0.056, 0.08], [0.04, 0.058, 0.082, 0.108, 0.128, 0.134])


def shoe_pattern():
    import shoes as K

    def parts(k, u, y, z, out):
        out = np.where((y < guard_heel(z)) & (z > -0.05), K.PART['heel'], out)
        return np.where((y < guard_toe(z)) & (z < -0.05), K.PART['toe'], out)

    def edge(k, u, y, z):
        # how far a point is over the edge of the guard nearest it
        t, h = (y - guard_toe(z)) * 0.88, (y - guard_heel(z)) * 0.75
        return np.where(z < -0.048, t, h)

    def carve(k, u, y, z):
        # (the guards lie over the upper, a hair proud of it)
        return -0.0016 * smooth(0.0012, -0.0012, edge(k, u, y, z))

    return dict(
        x=SHOE_X, toe=-0.188, heel=0.076, wide=1.06,
        crown=[(-0.188, 0.082), (-0.165, 0.095), (-0.138, 0.099), (-0.11, 0.104), (-0.084, 0.116), (-0.058, 0.135), (-0.03, 0.152), (0.0, 0.14), (0.076, 0.108)], round=2.5,
        ankle=dict(y=[0.03, 0.09, 0.122, 0.15, 0.21], rx=[0.041, 0.039, 0.0385, 0.041, 0.042], rz=[0.05, 0.047, 0.0455, 0.047, 0.048], cz=[0.022, 0.021, 0.016, 0.012, 0.012]),
        top=[(-0.06, 0.162), (-0.034, 0.157), (0.0, 0.142), (0.028, 0.145), (0.058, 0.158)], hole=0.007, floor=0.1, pad=(0.0036, 0.011), blend=0.026,
        sole=[(-0.188, 0.06), (-0.165, 0.05), (-0.12, 0.0425), (-0.06, 0.041), (0.0, 0.045), (0.04, 0.049), (0.076, 0.055)],
        ground=[(-0.188, 0.013), (-0.172, 0.005), (-0.152, 0.0003), (-0.12, 0.0), (-0.066, 0.0), (-0.0545, 0.0135), (-0.018, 0.0135), (-0.006, 0.0), (0.05, 0.0), (0.064, 0.002), (0.076, 0.009)],
        proud=(0.0048, 0.0088), line=(0.17, 0.0012), lugs=(0.034, 0.003), edge=0.006,
        tongue=(0.176, -0.043, 0.021, 0.0045), lean=0.25,
        stay={'at': (-0.114, 0.103), 'half': (0.0085, 0.0155), 'wide': 0.0125, 'proud': 0.0022},
        laces=(4, 0.003), bow=0.03, parts=parts, carve=carve, edge_at=edge, bend=(-0.09, 0.022),
    )


def g_shoes():
    import shoes as K

    return K.make_shoes(shoe_pattern(), MAT['shoe'], 0.002, 5600, 0.55, 'shoes')


def g_hand(s, L):
    """A bare forearm out of the bunched sleeve, and her hand (one garment
    each side, meshed finely enough for its fingers)."""
    S, E, W, dn, out = arm_frame(s)
    H = HANDS[L]
    B0 = S + BUNCH_U * dn
    fore = round_cone(B0 - 0.01 * dn, W - 0.004 * dn, 0.0232, 0.0165)
    owners = [(fore, by_axis(W, dn, [(-0.03, 'fore' + L), (0.01, 'hand' + L)]))] + H.parts()

    def field(p):
        return smin(fore(p), H.field(p), 0.012)

    lo, hi = H.box()
    lo = np.minimum(lo, np.minimum(B0, W) - 0.045)
    hi = np.maximum(hi, np.maximum(B0, W) + 0.045)
    g = Garment('hand' + L, MAT['hand'], 0.0011, lo, hi, field, owners, 3400, tau=0.0009, outline=0.6)
    g.sparse = True
    return g


# --------------------------------------------------------------------------------
# backpack, straps, sketchbook
# --------------------------------------------------------------------------------


def pack_prims():
    P = PACK
    c, h = V(*P['c']), P['half']
    body = round_box(c, h, P['r'])
    # the top rounds over into the lid
    lid = ellipsoid(c + V(0, h[1] - 0.014, 0.0), (h[0] - 0.003, 0.05, h[2] + 0.003))
    # a deep pocket low on its back, its own box, and a flat panel over it
    pocket = round_box(c + V(0, -0.066, h[2] + 0.014), (0.076, 0.053, 0.021), 0.014)
    panel = round_box(c + V(0, 0.035, h[2] + 0.001), (0.078, 0.062, 0.0085), 0.0085)
    # a mesh pocket on her left with a flask standing in it; a loop to carry
    # it by
    side = c + V(-h[0] - 0.014, -0.082, 0.004)
    mesh = round_cone(side - V(0, 0.018, 0), side + V(0, 0.026, 0), 0.031, 0.0325)
    flask = round_cone(side, side + V(0, 0.072, 0), 0.0255, 0.0255)
    cap = round_box(side + V(0, 0.098, 0), (0.0185, 0.012, 0.0185), 0.008)
    handle = torus_axis(c + V(0, h[1] + 0.03, -0.028), (0, 0.25, 1), 0.021, 0.0062)
    return body, lid, pocket, panel, mesh, flask, cap, handle


def pack_top():
    """The line the lid closes along (rest height)."""
    return PACK['c'][1] + PACK['half'][1] - 0.028


def g_pack():
    body, lid, pocket, panel, mesh, flask, cap, handle = pack_prims()
    top = pack_top()

    def body_fn(p):
        # (cut level under the lid, so the opening shows when it lifts)
        return smax(body(p), p[:, 1] - top, 0.004)

    bodyP = Prim(body_fn, body.lo, body.hi)

    def field(p):
        # (the lid sits down over the body with a lip of its own)
        d = np.minimum(bodyP(p), smax(lid(p), top - 0.004 - p[:, 1], 0.004) - 0.0022)
        d = smin(d, panel(p), 0.004)
        d = smin(d, pocket(p), 0.005)
        m = smin(mesh(p), smin(flask(p), cap(p), 0.003), 0.0015)
        m = smin(d, m, 0.004)
        # (soft: the canvas slumps a little)
        m = m + 0.0014 * creases(p, (12, 7, 12), 61, width=0.7)
        return smin(m, handle(p), 0.005)

    owners = [(q, rigid('pack')) for q in (bodyP, pocket, panel, mesh, flask, cap)] + [(lid, rigid('packLid')), (handle, rigid('packLid'))]

    def details(p, n, own):
        # x: which part (0 the body, 1 the lid, 2 the pocket, 3 the panel, 4
        # the mesh, 5 the flask, 6 its cap, 7 the handle); y: on the body's
        # top (the dark opening the lid covers)
        part = np.array([0, 2, 3, 4, 5, 6, 1, 7])[own.argmax(1)]
        open_ = own[:, 0] * smooth(top - 0.006, top - 0.001, p[:, 1])
        return np.stack([part.astype(float), open_, np.zeros(len(p)), np.zeros(len(p))], 1)

    lo = V(*PACK['c']) - V(0.17, 0.17, 0.08)
    hi = V(*PACK['c']) + V(0.13, 0.22, 0.12)
    return Garment('pack', MAT['pack'], 0.0028, lo, hi, field, owners, 4200, tau=0.0015, details=details, outline=0.62)


def strap_path(s, prims):
    """A shoulder strap: from the pack's top, over the shoulder, down the
    front of the chest, under the arm and back to the pack's lower corner -
    laid on the sweater all the way (and which way is off it, at each point)."""
    pts = np.array([
        V(s * 0.05, 1.01, 0.09),
        V(s * 0.06, 1.062, 0.05),
        V(s * 0.063, 1.085, 0.0),
        V(s * 0.064, 1.05, -0.05),
        V(s * 0.066, 0.99, -0.075),
        V(s * 0.071, 0.925, -0.085),
        V(s * 0.092, 0.865, -0.07),
        V(s * 0.116, 0.838, 0.0),
        V(s * 0.1, 0.825, 0.075),
    ])
    pts = B.curve(pts, 22)
    f = lambda p: sweater_smooth(p, prims)
    for _ in range(4):
        n = B.gradient(f, pts)
        pts = pts - (f(pts) - 0.0085)[:, None] * n
    return pts, B.gradient(f, pts)


def g_straps():
    parts, owners, buckles = [], [], []
    prims = sweater_prims()
    for s, L in SIDES:
        pts, ups = strap_path(s, prims)
        st = B.ribbon(pts, np.interp(np.arange(len(pts)), [0, 9, 11, 21], [0.0155, 0.0145, 0.0095, 0.0085]), ups, 0.5)
        parts.append(st)
        owners.append((st, along(lambda p: p[:, 2], [(0.05, 'chest'), (0.09, 'pack')])))
        # a buckle where the strap is adjusted, on the chest
        k = int(np.argmin(np.abs(pts[:, 1] - 0.95) + 9 * (pts[:, 2] > 0)))
        up, ax = ups[k], unit3(pts[k + 1] - pts[k - 1])
        up = unit3(up - ax * (up @ ax))
        bk = round_box(pts[k] + 0.004 * up, (0.0165, 0.0125, 0.0055), 0.004, np.stack([np.cross(ax, up), ax, up], 1))
        parts.append(bk)
        owners.append((bk, rigid('chest')))

    def field(p):
        out = np.full(len(p), 1.0)
        for q in parts:
            out = np.minimum(out, q(p))
        return out

    def details(p, n, own):
        bk = own[:, 1] + own[:, 3]
        return np.stack([bk, np.zeros(len(p)), np.zeros(len(p)), np.zeros(len(p))], 1)

    return Garment('straps', MAT['strap'], 0.0028, (-0.15, 0.78, -0.12), (0.15, 1.12, 0.14), field, owners, 1500, tau=0.006, details=details, outline=0.7)


def book_frame():
    """The sketchbook in her right hand: gripped at its top outer corner, the
    cover facing forward, hanging down and in across her thigh."""
    S, E, W, dn, out = arm_frame(1)
    fw = V(0, 0, -1)
    # the book's own axes: across (toward the body), down, and out of its cover
    ax = -out
    ay = dn
    az = fw
    # (its back cover against her palm and fingers, its outer edge just
    # past them for her thumb to close round)
    c = W + 0.072 * dn - 0.043 * out + 0.0205 * fw
    return c, np.stack([ax, ay, az], 1)


BOOK = dict(half=(0.068, 0.092, 0.0085))


def g_book():
    c, R = book_frame()
    h = BOOK['half']
    cover = round_box(c, h, 0.004, R)
    owners = [(cover, rigid('handR'))]

    def details(p, n, own):
        # the book's own coordinates: across, down (from its top edge), out of
        # the cover (+ front, - back); w: on the spiral
        q = (p - c) @ R
        return np.stack([q[:, 0] / h[0], (q[:, 1] + h[1]) / (2 * h[1]), q[:, 2] / h[2], np.zeros(len(p))], 1)

    g = Garment('book', MAT['book'], 0.0026, c - 0.14, c + 0.14, cover, owners, 900, tau=0.004, details=details, outline=0.7)
    # the wire along its top edge: rings through both covers, drawn as wire
    import shoes as K

    vs, ns, fs, k = [], [], [], 0
    for i in range(11):
        u = -h[0] + 0.01 + i * (2 * h[0] - 0.02) / 10
        a = np.linspace(0.35, 2 * math.pi - 0.35, 13)
        # (round the edge: from the front cover over the top to the back)
        ring = np.array([c + R @ V(u + 0.0012 * math.sin(t), -h[1] - 0.0015 + 0.0085 * math.cos(t), 0.0118 * math.sin(t)) for t in a])
        v, m, f = K.tube(ring, 0.00165, 5, 1.0, np.repeat((R @ V(1, 0, 0))[None], len(a), 0))
        vs.append(v), ns.append(m), fs.append(f + k)
        k += len(v)
    det = np.zeros((k, 4))
    det[:, 3] = 1
    g.add = (np.concatenate(vs), np.concatenate(ns), np.concatenate(fs), det)
    return g


# --------------------------------------------------------------------------------
# the volumes the simulated hair is kept off (bind space, each with its bone)
# --------------------------------------------------------------------------------


def hair_colliders():
    S_ = SWEATER
    ell = lambda b, cr: dict(bone=b, kind='ell', c=list(cr[0]), r=list(cr[1]))
    out = []
    for s, L in SIDES:
        S, E, W, d, o = arm_frame(s)
        out.append(dict(bone='clav' + L, kind='cap', a=list(S - 0.01 * d), b=list(S + 0.03 * d), ra=S_['cap'] + 0.004, rb=S_['cap']))
        out.append(dict(bone='arm' + L, kind='cap', a=list(S + 0.01 * d), b=list(E), ra=0.037, rb=0.042))
    out.append(dict(bone='neck', kind='cap', a=[0, 1.05, 0.012], b=[0, 1.2, 0.006], ra=0.031, rb=0.029))
    # the body last: the head under the cap, the pack and the sweater
    placed = lambda c, r: (tuple(from_head(c)), tuple(HEAD_S * x for x in r))
    out.append(ell('head', placed(*CRAN)))
    out.append(ell('head', placed((0, 1.255, -0.02), (0.095, 0.085, 0.085))))
    out.append(ell('pack', (PACK['c'], tuple(h + 0.01 for h in PACK['half']))))
    out.append(ell('chest', S_['chest']))
    out.append(ell('chest', S_['yoke']))
    out.append(ell('spine', S_['belly']))
    return [{k: (round(float(v), 5) if isinstance(v, float) else [round(float(x), 5) for x in v] if isinstance(v, (list, tuple)) else v) for k, v in c.items()} for c in out]


def build():
    t0 = time.time()
    build_rig()
    garments = [g_head(), g_hair(), g_fringe(), g_tee(), g_sweater(), g_shorts(), g_legs(), g_shoes(), g_hand(-1, 'L'), g_hand(1, 'R'), g_pack(), g_straps(), g_book()]
    rig = dict(
        hipY=HIP_Y, hipJoint=list(HIP_JOINT), thigh=THIGH, shin=SHIN, toe=list(TOE), chestY=CHEST_Y, headY=HEAD_Y,
        shoulder=list(SHOULDER), upperArm=UPPER_ARM, forearm=FOREARM, armRest=ARM_REST,
        hair=[dict(name=n, dir=[float(x) for x in unit3(V(*piv) - from_head(CRAN[0]))], **k) for n, piv, k in HAIR_BONES],
        cran=[[round(float(x), 5) for x in from_head(CRAN[0])], [round(HEAD_S * x, 5) for x in CRAN[1]]], hairThick=round(HEAD_S * HAIR_THICK, 5),
        cloth=hair_colliders(),
        pack=dict(c=list(PACK['c']), half=list(PACK['half']), pivot=list(PACK_PIVOT), lid=list(LID_PIVOT)),
        sockTop=SOCK_TOP, packTop=pack_top(), shortsHem=SHORTS_HEM, shoeX=SHOE_X,
        stripe=list(STRIPE), bunchU=BUNCH_U, kneeY=KNEE_Y, hem=SWEATER['hem'], book=BOOK['half'],
        hands=[HANDS['L'].rig(), HANDS['R'].rig()],
    )
    B.export(garments, OUT, MAT, rig, 'explorer', 'explorer.py')
    print(f'explorer: {time.time() - t0:.1f}s')


if __name__ == '__main__':
    build()
