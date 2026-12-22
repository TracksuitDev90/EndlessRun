#!/usr/bin/env python3
"""Sculpt the elder and write assets/elder/runner.json + runner.bin.

The third runner, sculpted the same way as the wayfarer and the explorer
(build.py: every garment one signed-distance field of volumes blended smoothly
into each other, polygonised, skinned by which volume owns each point,
linework drawn by the game's character shader), to his reference sheet
(tools/characters/elder-sheet.jpg): an incredibly old man, the tallest of the
runners - about two metres stood up straight, though he never is: he goes
bent at the waist. Rail thin, a little pot belly on him; a long, weathered
face, pale and papery, with an enormously long nose and big ears that stand
out from his head; long white hair swept straight back off a high forehead,
down to his collar; bushy white brows; large orange glasses; a drooping moustache
running into an incredibly long white beard (all but its roots is simulated in
the game - src/game/elder.js - so that it streams and swings round him); a
flowing teal robe, open down the front over a sea-green under-robe, its hood
down on his back, wide bell sleeves, a brown sash knotted under his belly (the
robe's skirt is simulated too); brown leggings and old soft boots with turned
cuffs; and his long, twisted walking stick, gripped in his right hand.

Run from the repository root:

    pip install numpy scipy scikit-image fast-simplification
    python3 tools/runner/elder.py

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
from build import creases, pipes, smin_prim, V, smin, smax, smooth, clamp, ellipsoid, round_cone, stroke, round_box, torus_y, Prim, rot_x, rot_y, rot_z, Garment, rigid, by_y, by_axis, along  # noqa: E402

OUT = os.path.join(os.path.dirname(__file__), '..', '..', 'assets', 'elder')
SIDES = [(-1, 'L'), (1, 'R')]

# --------------------------------------------------------------------------------
# rig: the game's skeleton (the bones the game drives are named as the other
# runners'), proportioned to his sheet: about two metres to the crown stood
# up straight, eight heads tall, long in the leg (the hip joints just over
# half his height) and long in the arm. He is sculpted upright; the game
# bends him at the waist.
# --------------------------------------------------------------------------------

HIP_Y = 1.04
HIP_JOINT = (0.074, 1.01)
THIGH = 0.47
SHIN = 0.462
TOE = (0.06, 0.13)
CHEST_Y = 1.36
SHOULDER = (0.158, 1.6)
UPPER_ARM = 0.325
FOREARM = 0.3
ARM_REST = 0.3
NECK_Y = 1.6
HEAD_Y = 1.74
KNEE_Y = HIP_JOINT[1] - THIGH

# the head: cranium (centre, radii)
CRAN = ((0, 1.888, 0.012), (0.096, 0.108, 0.108))
# the robe's skirt is simulated from just under the sash; the sculpted robe
# stops there
SASH_Y = 1.03
SKIRT_TOP = 1.005
# the walking stick, in its own frame (the tip on the ground at the origin,
# the shaft up +y): how long it is and where he grips it
STAFF = dict(length=1.15, grip=1.01, r0=0.016, r1=0.021)

# springy bits on the head: [bone, pivot (body space), and how they swing in
# the game (stiffness Hz, damping, push, limit)]
HAIR_BONES = [
    ('wispT', (0.0, 1.97, 0.02), dict(f=2.2, z=0.12, k=1.8, lim=0.6)),
    ('wispL', (-0.085, 1.9, 0.045), dict(f=2.6, z=0.14, k=1.5, lim=0.5)),
    ('wispR', (0.085, 1.9, 0.045), dict(f=2.6, z=0.14, k=1.5, lim=0.5)),
    ('browL', (-0.03, 1.893, -0.088), dict(f=3.4, z=0.18, k=0.8, lim=0.3)),
    ('browR', (0.03, 1.893, -0.088), dict(f=3.4, z=0.18, k=0.8, lim=0.3)),
]

bone = B.bone
BONES, IDX = B.BONES, B.IDX


def arm_frame(s):
    d = V(s * math.sin(ARM_REST), -math.cos(ARM_REST), 0)
    S = V(s * SHOULDER[0], SHOULDER[1], 0)
    E = S + UPPER_ARM * d
    W = E + FOREARM * d
    out = V(s * math.cos(ARM_REST), math.sin(ARM_REST), 0)
    return S, E, W, d, out


FW = V(0, 0, -1)


# His hands (tools/runner/hands.py): long and bony, big-knuckled.
HAND_SIZE = 0.172
HAND_LOOK = dict(slim=0.86, knuckles=1.9, palm=0.82, wrist=1.05)
HANDS = {}


def grip_frame():
    """The right fist round the stick: where the shaft lies across his palm
    (just in from the knuckles, against the palm, the fingers closed round
    it) and which way (the knob end toward the thumb, which points forward
    with the arm hanging)."""
    S, E, W, dn, out = arm_frame(1)
    A = W + 0.074 * dn - 0.031 * out
    return A, FW


def staff_bind():
    """The stick as bound: its frame (rotation local -> body, the tip's
    position). Bound through the fist, it lies along it, the knob forward."""
    A, up = grip_frame()
    R = rot_x(-math.pi / 2)  # local +y -> body -z
    tip = A - STAFF['grip'] * up
    return R, tip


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
        # the bell of the sleeve hangs from here, swinging on a spring
        bone('cuff' + L, 'fore' + L, (0, -0.1, 0))
        bone('thigh' + L, 'hips', (s * HIP_JOINT[0], HIP_JOINT[1] - HIP_Y, 0))
        bone('shin' + L, 'thigh' + L, (0, -THIGH, 0))
        bone('foot' + L, 'shin' + L, (0, -SHIN, 0))
        bone('toe' + L, 'foot' + L, (0, -TOE[0], -TOE[1]))
    bone('sim', None, (0, 0, 0))
    R, tip = staff_bind()
    bone('staff', 'sim', tip, (1, 0, 0), -math.pi / 2)
    for H in make_hands().values():
        H.add_bones()


def make_hands():
    """The left hangs open and loose; the right is shut round his stick, each
    finger closed round the shaft and the thumb over them."""
    for s, L in SIDES:
        S, E, W, dn, out = arm_frame(s)
        if s > 0:
            A, up = grip_frame()
            args = (s, L, W, dn, out, FW, HAND_SIZE)
            pose = hands.wrap(args, A, up, STAFF['r1'], **HAND_LOOK)
            r = STAFF['r1']

            def inside(p, A=A, up=up, r=r):
                v = p - A
                v = v - np.outer(v @ up, up)
                return r - np.linalg.norm(v, axis=1)

            # (the thumb's tip over the middle finger's middle bone, round the
            # far side of the shaft from the palm)
            Hw = hands.Hand(*args, pose=pose, **HAND_LOOK)
            mid = Hw.digits[1]['pts']
            target = mid[1] + 0.55 * (mid[2] - mid[1]) + (FW * 0.012) - out * 0.012
            pose = hands.clasp(args, pose, inside, target, **HAND_LOOK)
            print('  grip', [[round(x, 2) for x in f] for f in pose['fingers']], 'thumb', [round(x, 2) for x in pose['thumb']])
            HANDS[L] = hands.Hand(*args, pose=pose, **HAND_LOOK)
        else:
            HANDS[L] = hands.Hand(s, L, W, dn, out, FW, HAND_SIZE, **HAND_LOOK)
    return HANDS


MAT = dict(face=1, hair=2, robe=3, under=4, legs=5, sash=6, boot=7, hand=8, hood=9, skirt=10, staff=11, glasses=12, beard=13)


def placed(prim, R, t):
    """A volume sculpted in its own frame, placed by rotation R (local ->
    body) and translation t."""
    t = V(*t)

    def fn(p):
        return prim.fn((p - t) @ R)

    corners = np.array([[x, y, z] for x in (prim.lo[0], prim.hi[0]) for y in (prim.lo[1], prim.hi[1]) for z in (prim.lo[2], prim.hi[2])])
    w = corners @ R.T + t
    return Prim(fn, w.min(0), w.max(0))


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


def union(prims):
    lo = np.min([q.lo for q in prims], axis=0)
    hi = np.max([q.hi for q in prims], axis=0)

    def fn(p):
        return np.min([q.fn(p) for q in prims], axis=0)

    return Prim(fn, lo, hi)


# --------------------------------------------------------------------------------
# head, hair, beard and glasses
# --------------------------------------------------------------------------------


def head_prims():
    # long and lean: a high domed cranium over a long face, the cheeks hollow
    # under bony cheekbones, a heavy brow, a long jaw (the beard hides most
    # of it)
    cran = ellipsoid(*CRAN)
    face = ellipsoid((0, 1.832, -0.026), (0.079, 0.088, 0.08))
    cheeks = [ellipsoid((s * 0.057, 1.84, -0.05), (0.034, 0.026, 0.034)) for s, _ in SIDES]
    brow = ellipsoid((0, 1.884, -0.07), (0.076, 0.02, 0.034))
    jaw = ellipsoid((0, 1.782, -0.018), (0.068, 0.048, 0.07))
    chin = ellipsoid((0, 1.758, -0.058), (0.032, 0.028, 0.03))
    return cran, face, cheeks, brow, jaw, chin


def skull(p):
    cran, face, cheeks, brow, jaw, chin = head_prims()
    d = smin(cran(p), face(p), 0.05)
    for c in cheeks:
        d = smin(d, c(p), 0.025)
    d = smin(d, brow(p), 0.03)
    d = smin(d, jaw(p), 0.04)
    return smin(d, chin(p), 0.03)


def ear_prims(s):
    R = rot_y(s * 0.82) @ rot_z(-s * 0.16)
    c = V(s * 0.124, 1.862, 0.024)
    shell = smin_prim(ellipsoid(c, (0.0125, 0.052, 0.042), R), ellipsoid(c + R @ V(s * 0.002, 0.034, 0.012), (0.011, 0.034, 0.028), R @ rot_x(0.35)), 0.02)
    lobe = ellipsoid(c + V(s * 0.002, -0.052, -0.006), (0.0115, 0.022, 0.019), R)
    # the bowl of the ear, hollowed out of its front
    n = R @ V(0, 0, -1)
    bowl = ellipsoid(c + 0.0125 * n + V(s * 0.004, 0.006, 0), (0.0105, 0.045, 0.028), R)
    return shell, lobe, bowl


def g_head():
    cran, face, cheeks, brow, jaw, chin = head_prims()
    # the nose: enormously long - out from between his eyes and down, fuller
    # all the way to a heavy drooping tip that hangs over the moustache
    nose = stroke([V(0, 1.882, -0.095), V(0, 1.858, -0.132), V(0, 1.816, -0.164), V(0, 1.777, -0.181), V(0, 1.757, -0.181)], [0.0105, 0.0145, 0.0185, 0.0195, 0.0125])
    wings = [ellipsoid((s * 0.0165, 1.808, -0.137), (0.0125, 0.015, 0.018), rot_x(0.5)) for s, _ in SIDES]
    ears = [ear_prims(s) for s, _ in SIDES]
    # a long, thin neck rising out of the robe's collar
    neck = round_cone((0, 1.56, 0.022), (0, 1.79, 0.008), 0.041, 0.039)

    def field(p):
        d = skull(p)
        d = smin(d, nose(p), 0.014)
        for w in wings:
            d = smin(d, w(p), 0.01)
        for shell, lobe, bowl in ears:
            e = smin(shell(p), lobe(p), 0.01)
            e = smax(e, -bowl(p), 0.004)
            d = smin(d, e, 0.009)
        return smin(d, neck(p), 0.03)

    head = rigid('head')
    owners = [(cran, head), (face, head), (brow, head), (jaw, head), (chin, head), (nose, head)] + [(c, head) for c in cheeks] + [(w, head) for w in wings]
    owners += [(q, head) for e in ears for q in e[:2]]
    owners.append((neck, by_y([(1.62, 'chest'), (1.68, 'neck'), (1.76, 'head')])))

    def details(p, n, own):
        # w: on an ear
        ear = own[:, 10:14].sum(1)
        return np.concatenate([p, ear[:, None]], 1)

    return Garment('head', MAT['face'], 0.0022, (-0.19, 1.48, -0.215), (0.19, 2.03, 0.16), field, owners, 3400, details=details, outline=0.6)


def on_cran(theta, elev, lift=0.0):
    """A point on the cranium at azimuth theta (0 = front, + toward his
    right) and elevation elev, lifted off it along its normal."""
    c, r = V(*CRAN[0]), V(*CRAN[1])
    u = V(math.sin(theta) * math.cos(elev), math.sin(elev), -math.cos(theta) * math.cos(elev))
    p0 = c + r * u
    n = u / r ** 2
    n /= np.linalg.norm(n)
    return p0 + n * lift, n


def wisp(pts, r0):
    k = len(pts)
    radii = [r0 * (1.0 - 0.8 * i / (k - 1)) for i in range(k)]
    radii[-1] = r0 * 0.1
    return stroke([V(*q) for q in pts], radii)


def over(al, ph, lift=0.0):
    """A point on the cranium by degrees: ph over the top of the head from
    the front (0) by the crown (90) to the back (180) and on down to the
    nape, al off to the side (+ his left); lifted off it along its normal."""
    a, h = math.radians(al), math.radians(ph)
    c, r = V(*CRAN[0]), V(*CRAN[1])
    u = V(math.sin(a), math.cos(a) * math.sin(h), -math.cos(a) * math.cos(h))
    n = u / r ** 2
    return c + r * u + n / np.linalg.norm(n) * lift


def on_face(th, y, lift=0.0):
    """A point on his face at height y, at azimuth th round from the front,
    standing off the skin by lift."""
    t = np.linspace(0.02, 0.2, 400)
    q = np.stack([math.sin(th) * t, np.full(400, y), -0.015 - math.cos(th) * t], 1)
    return q[np.argmax(skull(q) > lift)]


def g_hair():
    """A full head of long white hair, swept straight back off his high
    forehead in thick locks, over the crown and down to his collar where their
    ends flick out; more of it swept back over his ears; stray hairs curling
    off all over; and his brows, bushy and pale, drawn up in the middle and
    drooping away to the sides, so that he always looks a little sorry."""

    def cap(p):
        return skull(p) - 0.0085

    # the hairline: high over the forehead, back a little at the temples,
    # over the ears and down behind them to a low nape
    def hairline(p):
        th = np.abs(np.arctan2(p[:, 0], -(p[:, 2] - 0.012)))
        return np.interp(th, [0, 0.4, 0.8, 1.1, 1.35, 1.6, 1.85, 2.4, math.pi], [1.962, 1.965, 1.957, 1.93, 1.9, 1.905, 1.84, 1.785, 1.775])

    base = Prim(lambda p: smax(cap(p), hairline(p) - p[:, 1], 0.008), (-0.14, 1.72, -0.12), (0.14, 2.03, 0.15))
    rnd = np.random.default_rng(23)
    J = lambda k: rnd.uniform(-k, k)
    side, back, top, brows = [], [], [], []
    # off the forehead, back over the crown
    for al in (-56, -40, -25, -9, 6, 21, 37, 54):
        p0 = 49 + 0.24 * abs(al) + J(2)
        q = [over(al, p0, -0.002), over(al * 1.05 + J(3), p0 + 24, 0.0135), over(al * 1.05 + J(4), p0 + 62, 0.013), over(al * 0.95 + J(5), p0 + 98, 0.0155)]
        tip = q[-1] + V(q[-1][0] * 0.12 + J(0.006), -0.032, 0.012 + rnd.uniform(0, 0.012))
        back.append(stroke(q + [tip], [0.009, 0.0165, 0.0185, 0.0145, 0.0015]))
    # down the back of the head to his collar
    for ph0, als, fall, r0 in [(106, (-62, -44, -27, -9, 9, 27, 44, 62), 0.098, 0.0185), (150, (-58, -37, -18, 0, 18, 37, 58), 0.088, 0.0165)]:
        for al in als:
            al = al + J(4)
            a, b, c = over(al, ph0, 0.002), over(al * 1.02, ph0 + 30, 0.0145), over(al, ph0 + 56, 0.018)
            f = fall + J(0.014)
            d = c + V(c[0] * 0.05 + J(0.008), -f * 0.6, 0.004)
            e = d + V(c[0] * 0.22 + J(0.012), -f * 0.42, 0.022 + rnd.uniform(0, 0.022))
            back.append(stroke([a, b, c, d, e], [r0 * k for k in (0.6, 1.0, 1.0, 0.75, 0.08)]))
    # swept back from the temples over the tops of his ears
    for s in (-1, 1):
        for e0, e1, e2, dy, r0 in [(0.4, 0.44, 0.12, -0.055, 0.0135), (0.58, 0.6, 0.3, -0.05, 0.016), (0.74, 0.78, 0.5, -0.045, 0.0165)]:
            q = [on_cran(s * 1.05, e0, 0.0)[0], on_cran(s * 1.45, e1, 0.013)[0], on_cran(s * 1.95, e2, 0.016)[0]]
            c = on_cran(s * 2.3, e2 - 0.35, 0.02)[0]
            tip = c + V(s * (0.016 + rnd.uniform(0, 0.012)), dy * 0.7, 0.016)
            side.append(stroke(q + [c, tip], [r0 * k for k in (0.5, 0.95, 1.0, 0.7, 0.08)]))
    # stray hairs, curling off the crown and out over his ears
    for al, ph, L, turn in [(12, 80, 0.075, -1), (-36, 90, 0.07, -1), (60, 100, 0.075, 1), (-62, 104, 0.075, -1), (67, 60, 0.055, 1), (-68, 64, 0.055, -1)]:
        a = over(al, ph, 0.004)
        n = over(al, ph, 1.0) - over(al, ph, 0.0)
        t = over(al, ph + 6, 0.0) - over(al, ph, 0.0)
        t = t / np.linalg.norm(t)
        w = np.cross(n, t) * turn
        top.append(stroke([a, a + n * L * 0.3 + t * L * 0.2, a + n * L * 0.45 + t * L * 0.5 + w * L * 0.15, a + n * L * 0.36 + t * L * 0.8 + w * L * 0.4, a + n * L * 0.16 + t * L * 0.86 + w * L * 0.62], [0.0085, 0.0062, 0.0046, 0.003, 0.0007]))
    # brows: bushy tufts, up at the inner end, drooping past the frames
    for s, L in SIDES:
        tufts = []
        for x0, y0, x1, y1, r0 in [(0.013, 1.9, 0.034, 1.913, 0.0078), (0.018, 1.899, 0.052, 1.906, 0.0092), (0.032, 1.902, 0.07, 1.895, 0.009), (0.046, 1.899, 0.085, 1.88, 0.0078)]:
            z = lambda x: -0.107 + 5.2 * x * x
            tufts.append(stroke([V(s * x0, y0, z(x0)), V(s * (x0 + x1) / 2, (y0 + y1) / 2 + 0.004, z((x0 + x1) / 2) - 0.004), V(s * x1, y1, z(x1) - 0.002)], [r0 * 0.7, r0, r0 * 0.12]))
        brows.append(tufts)

    def field(p):
        d = base(p)
        for q in back + side:
            d = smin(d, q(p), 0.0045)
        for q in top + brows[0] + brows[1]:
            d = smin(d, q(p), 0.003)
        return d

    head = rigid('head')
    swing = along(lambda p: p[:, 0], [(-0.075, 'wispL'), (-0.03, 'head'), (0.03, 'head'), (0.075, 'wispR')])
    # (the ends of the locks behind lift with the crown's as he runs)
    fall = lambda q: by_y([(1.8, 'wispT'), (1.88, 'head')])
    owners = [(base, head)] + [(q, fall(q)) for q in back] + [(q, swing) for q in side] + [(q, rigid('wispT')) for q in top]
    for tufts, (s, L) in zip(brows, SIDES):
        owners += [(q, rigid('brow' + L)) for q in tufts]
    locks = back + side + top + brows[0] + brows[1]
    return Garment('hair', MAT['hair'], 0.0021, (-0.24, 1.66, -0.17), (0.24, 2.12, 0.24), field, owners, 5000, tau=0.005, details=B.hair_details(locks, 1, CRAN[0], 0.1), outline=0.6)


# The beard: sculpted, only what sits still on the face - the hair over the
# jaw and cheeks, up to the sideburns, and the drooping moustache; the long
# beard hangs from under it (simulated: src/game/elder.js), its roots pinned
# along this line under the jaw (head space, by angle round from the chin).
BEARD = dict(c=(0.0, 1.79, -0.03), rx=0.074, rz=0.046, y0=1.738, y1=1.79, reach=1.36, cols=11)


def beard_root(u):
    """Where the long beard's column u (-1 at his right jaw .. 1 at his left,
    0 under the chin) is rooted, inside the sculpted beard."""
    th = u * BEARD['reach']
    c = V(*BEARD['c'])
    y = BEARD['y0'] + (BEARD['y1'] - BEARD['y0']) * abs(u) ** 1.6
    return V(c[0] + math.sin(th) * BEARD['rx'], y, c[2] - math.cos(th) * BEARD['rz'])


def g_beard():
    """The hair of the beard where it grows on his face: from the sideburns
    down over the jaw in long, waving locks, all drawn in toward the long
    beard under his chin and running down over the top of it; and the
    moustache, two sweeps of it from under his nose, down over his mouth and
    away into the rest."""

    def growth(p):
        th = np.abs(np.arctan2(p[:, 0], -(p[:, 2] + 0.01)))
        top = np.interp(th, [0, 0.25, 0.55, 0.95, 1.25, 1.42, 1.6], [1.8, 1.803, 1.808, 1.826, 1.86, 1.89, 1.89])
        return np.maximum(p[:, 1] - top, (th - 1.5) * 0.1)

    thick = lambda p: 0.007 + 0.017 * smooth(1.83, 1.75, p[:, 1])
    mass = Prim(lambda p: smax(skull(p) - thick(p), growth(p), 0.01), (-0.15, 1.64, -0.17), (0.15, 1.92, 0.1))
    # it fills right out under the chin, where the long beard hangs from
    chinful = ellipsoid((0, 1.735, -0.06), (0.076, 0.06, 0.056))
    rnd = np.random.default_rng(31)
    J = lambda k: rnd.uniform(-k, k)
    locks = []
    # the cheeks' locks, two layers of them
    for row, (ths, drop, r0) in enumerate([(np.linspace(-1.36, 1.36, 10), 0.03, 0.0145), (np.linspace(-1.2, 1.2, 9), 0.0, 0.0155)]):
        for th in ths:
            y = np.interp(abs(th), [0, 0.5, 0.95, 1.36], [1.782, 1.79, 1.812, 1.862]) - drop
            a, b = on_face(th, y, 0.002), on_face(th * 0.98, y - 0.034, 0.014)
            w = J(0.008)
            c = V(math.sin(th) * 0.084 + w, 1.735 - 0.01 * row + J(0.006), -0.05 - math.cos(th) * 0.058)
            if c[1] > b[1] - 0.015:
                c[1] = b[1] - 0.02
            d = V(c[0] * 0.9 - w * 1.6, c[1] - 0.038, c[2] - 0.004)
            e = V(c[0] * 0.8 + w, d[1] - 0.032 - rnd.uniform(0, 0.02), d[2] - 0.004)
            locks.append(stroke([a, b, c, d, e], [r0 * k for k in (0.55, 1.0, 1.05, 0.72, 0.09)]))
    # the moustache
    stache = []
    for s, _ in SIDES:
        stache.append(stroke([V(s * 0.004, 1.803, -0.128), V(s * 0.022, 1.79, -0.137), V(s * 0.043, 1.757, -0.129), V(s * 0.05, 1.712, -0.122), V(s * 0.043, 1.672, -0.121)], [0.0125, 0.0165, 0.015, 0.0105, 0.0012]))
        stache.append(stroke([V(s * 0.003, 1.796, -0.124), V(s * 0.014, 1.77, -0.133), V(s * 0.019, 1.732, -0.13), V(s * 0.011, 1.69, -0.126)], [0.0125, 0.0145, 0.012, 0.0012]))

    def field(p):
        d = smin(mass(p), chinful(p), 0.02)
        for q in locks + stache:
            d = smin(d, q(p), 0.0045)
        return d

    head = rigid('head')
    owners = [(mass, head), (chinful, head)] + [(q, head) for q in locks + stache]
    return Garment('beard', MAT['hair'], 0.002, (-0.16, 1.6, -0.19), (0.16, 1.93, 0.11), field, owners, 3000, tau=0.005, details=B.hair_details(locks + stache, 2, (0, 1.79, 0.0), 0.1), outline=0.6)


GLASSES = dict(y=1.862, z=-0.132, half=(0.0345, 0.0245), r=0.0036, gap=0.0175, tilt=0.12)


def g_glasses():
    """Large (but not comical) orange spectacles, perched on the bridge of
    his nose: thick rectangular rims with rounded corners, a bridge arched
    over the nose and the arms running back over his big ears."""
    G = GLASSES
    hx, hy = G['half']
    parts = []
    for s, _ in SIDES:
        cx = s * (G['gap'] + hx)
        c = V(cx, G['y'], G['z'])
        R = rot_x(-G['tilt']) @ rot_y(s * 0.08)

        def rim_fn(p, c=c, R=R):
            q = (p - c) @ R
            # a rounded rectangle in the lens plane, swept by a round tube
            k = 0.008
            dx = np.abs(q[:, 0]) - (hx - k)
            dy = np.abs(q[:, 1]) - (hy - k)
            ring = np.sqrt(np.maximum(dx, 0) ** 2 + np.maximum(dy, 0) ** 2) + np.minimum(np.maximum(dx, dy), 0) - k
            return np.sqrt(ring ** 2 + (q[:, 2] / 0.8) ** 2) - G['r']

        parts.append(Prim(rim_fn, c - V(hx + 0.01, hy + 0.01, 0.02), c + V(hx + 0.01, hy + 0.01, 0.02)))
        # the arm, from the rim's outer corner back over the ear
        a = c + V(s * (hx - 0.002), 0.012, 0.004)
        parts.append(stroke([a, a + V(s * 0.03, 0.0, 0.03), V(s * 0.107, G['y'] + 0.012, -0.012), V(s * 0.114, G['y'] - 0.002, 0.035)], [0.0035, 0.003, 0.003, 0.003]))
    bridge = stroke([V(-G['gap'] - 0.002, G['y'] + 0.008, G['z'] + 0.002), V(0, G['y'] + 0.014, G['z'] + 0.004), V(G['gap'] + 0.002, G['y'] + 0.008, G['z'] + 0.002)], [0.0035, 0.0035, 0.0035])
    parts.append(bridge)
    U = union(parts)
    owners = [(q, rigid('head')) for q in parts]
    return Garment('glasses', MAT['glasses'], 0.0013, U.lo - 0.01, U.hi + 0.01, U, owners, 1400, tau=0.004, outline=0.45)


# --------------------------------------------------------------------------------
# the robe: its top sculpted (the skirt is simulated), sleeves, hood, sash
# --------------------------------------------------------------------------------

ROBE = dict(
    chest=((0, 1.42, 0.022), (0.132, 0.16, 0.094)),
    yoke=((0, 1.553, 0.016), (0.148, 0.062, 0.086)),
    belly=((0, 1.16, -0.024), (0.136, 0.15, 0.124)),  # a little pot belly, for one so thin
    waist=((0, 1.05, -0.004), (0.138, 0.08, 0.112)),
    cap=0.058,
)
BELL = dict(r0=0.056, r1=0.118, end=0.33, point=0.055, shell=0.01)  # the bell sleeves (flare radii, how far down the arm they end)


def robe_prims():
    R_ = ROBE
    chest = ellipsoid(*R_['chest'])
    yoke = ellipsoid(*R_['yoke'])
    belly = ellipsoid(*R_['belly'])
    waist = ellipsoid(*R_['waist'])
    sleeves = []
    for S, E, W, d, out in [arm_frame(s) for s, _ in SIDES]:
        end = S + (UPPER_ARM + BELL['end']) * d
        sleeves.append(dict(
            S=S, E=E, W=W, d=d, out=out, end=end,
            cap=ellipsoid(S + 0.02 * d - 0.008 * out, (R_['cap'], R_['cap'], R_['cap'] * 0.92)),
            upper=round_cone(S + 0.01 * d, E, 0.056, 0.054),
            bell=round_cone(E - 0.02 * d, end + BELL['point'] * d, BELL['r0'], BELL['r1']),
            # the short cape over his shoulder, hanging to the elbow
            cape=round_cone(S - 0.012 * out + 0.0 * d, S + 0.34 * d + 0.012 * out, 0.066, 0.122),
        ))
    return chest, yoke, belly, waist, sleeves


def robe_body(p, prims):
    chest, yoke, belly, waist, sleeves = prims
    t = smin(chest(p), yoke(p), 0.05)
    t = smin(t, belly(p), 0.09)
    t = smin(t, waist(p), 0.06)
    for sl in sleeves:
        t = smin(t, sl['cap'](p), 0.06)
    return t


def bell_end(p, sl):
    """> 0 past the bell sleeve's open end: cut on a slant, so that it hangs
    in a long point behind (as the arm hangs; under it when the arm is
    raised)."""
    u = (p - sl['S']) @ sl['d']
    back = clamp((p[:, 2] - 0.0) / BELL['r1'], -1, 1)
    return u - (UPPER_ARM + BELL['end'] + BELL['point'] * 0.5 * (1 + back) ** 1.5)


def cape_end(p, sl):
    """> 0 past the hem of the short cape over his shoulder: ragged, hanging
    in points before and behind."""
    q = p - sl['S']
    u = q @ sl['d']
    a = np.arctan2(p[:, 2], q @ sl['out'])
    return u - (0.245 + 0.05 * np.abs(np.sin(a * 1.0 + 0.35)) ** 2.0 + 0.012 * (np.abs((a * 1.9) % 2 - 1) - 0.5))


def robe_smooth(p, prims):
    t = robe_body(p, prims)
    for sl in prims[4]:
        t = smin(t, smin(sl['upper'](p), sl['bell'](p), 0.03), 0.05)
    return t


def vneck(p):
    """> 0 outside the V of the under-robe showing down his front (m)."""
    x, y = np.abs(p[:, 0]), p[:, 1]
    half = 0.012 + 0.07 * smooth(1.3, 1.6, y)
    return np.maximum(x - half, p[:, 2] + 0.02)


def g_robe():
    prims = robe_prims()
    chest, yoke, belly, waist, sleeves = prims
    # (the hood's cloth gathered round his neck in a deep, loose roll)
    collar = torus_axis((0, 1.59, 0.012), (0, 1, 0.24), 0.079, 0.021)
    neckhole = round_cone((0, 1.55, 0.016), (0, 1.75, 0.01), 0.057, 0.06)

    def field(p):
        y = p[:, 1]
        t = robe_body(p, prims)
        # loose cloth: soft long folds hanging down the front and back
        t = t + (0.006 * pipes(np.arctan2(p[:, 0], p[:, 2]) * 2.1 + 0.25 * np.sin(y * 9)) + 0.0055 * creases(p, (14, 4, 14), 5)) * smooth(1.52, 1.25, y)
        # the under-robe lies a touch below the outer robe's open edges
        t = t + 0.005 * smooth(0.004, -0.004, vneck(p))
        t = smax(t, SKIRT_TOP - y, 0.01)
        t = smin(t, collar(p) + 0.005 * creases(p, (9, 22, 9), 8), 0.012)
        t = smax(t, -neckhole(p), 0.008)
        for sl in sleeves:
            u = (p - sl['S']) @ sl['d']
            # (creased where the sleeve gathers at the elbow)
            gather = 0.007 * creases(p, (11, 19, 11), 27, lean=0.8) * smooth(0.18, 0.3, u) * smooth(0.46, 0.36, u)
            up = sl['upper'](p) + gather
            bell = sl['bell'](p) + gather + (0.008 * creases(p, (15, 4, 15), 17) - 0.007) * smooth(0.36, 0.5, u)
            # the bell is a shell, open at its end
            shell = smax(bell, -(bell + BELL['shell']), 0.004)
            shell = smax(shell, bell_end(p, sl), 0.006)
            s = smin(up, shell, 0.03)
            t = smin(t, s, 0.045)
            cape = sl['cape'](p) + 0.008 * creases(p, (17, 4, 17), 37) * smooth(0.02, 0.16, u)
            t = smin(t, smax(smax(cape, -(cape + BELL['shell']), 0.004), cape_end(p, sl), 0.005), 0.012)
        return t

    torso_w = by_y([(1.06, 'hips'), (1.16, 'spine'), (1.3, 'spine'), (1.4, 'chest')])
    owners = [(chest, torso_w), (yoke, torso_w), (belly, torso_w), (waist, torso_w), (collar, by_y([(1.6, 'chest'), (1.66, 'neck')]))]
    n_torso = len(owners)
    for sl, (s, L) in zip(sleeves, SIDES):
        w = by_axis(sl['S'], sl['d'], [(-0.02, 'clav' + L), (0.1, 'arm' + L), (0.29, 'arm' + L), (0.35, 'fore' + L)])
        bw = by_axis(sl['S'], sl['d'], [(0.29, 'arm' + L), (0.35, 'fore' + L), (0.43, 'fore' + L), (0.5, 'cuff' + L)])
        cw = by_axis(sl['S'], sl['d'], [(-0.02, 'clav' + L), (0.27, 'arm' + L)])
        owners += [(sl['cap'], w), (sl['upper'], w), (sl['bell'], bw), (Prim(lambda p, sl=sl: np.maximum(np.maximum(sl['cape'](p), -(sl['cape'](p) + BELL['shell'])), cape_end(p, sl)), sl['cape'].lo, sl['cape'].hi), cw)]
    arms = [arm_frame(s) for s, _ in SIDES]

    def details(p, n, own):
        torso = own[:, :n_torso].sum(1)
        S = np.where(p[:, :1] < 0, arms[0][0], arms[1][0])
        d = np.where(p[:, :1] < 0, arms[0][3], arms[1][3])
        u = ((p - S) * d).sum(1)
        # x: on the body (not a sleeve), y: down the arm, z: across the V's
        # edge (m, < 0 inside it), w: on the inside of a bell sleeve
        bell = np.stack([sl['bell'](p) for sl in sleeves], 1).min(1)
        inside = (bell < -BELL['shell'] * 0.5).astype(float) * (1 - torso)
        # (on the short cape: its own underside)
        cape = own[:, n_torso + 3] + own[:, n_torso + 7]
        under = np.stack([sl['cape'](p) for sl in sleeves], 1).min(1) < -BELL['shell'] * 0.5
        inside = np.where(cape > 0.5, under, inside)
        return np.stack([torso, u, vneck(p), inside], 1)

    def mats(p, n, own):
        return np.where((vneck(p) < 0) & (own[:, :4].sum(1) > 0.5), MAT['under'], MAT['robe'])

    g = Garment('robe', MAT['robe'], 0.004, (-0.54, 0.8, -0.25), (0.54, 1.68, 0.19), field, owners, 7600, tau=0.012, details=details, mats=mats, outline=0.75)

    def loose(p, n, own):
        d = details(p, n, own)
        cape = own[:, n_torso + 3] + own[:, n_torso + 7]
        return np.maximum(cape * smooth(0.06, 0.26, d[:, 1]), (1 - d[:, 0]) * 0.8 * smooth(0.36, 0.6, d[:, 1]))

    g.loose = loose
    return g


HOOD = dict(top=1.672, mid=1.592, tip=1.33, half=0.158, puff=0.05, inner=0.012)


def g_hood():
    """The robe's hood, down: lying in soft bunched folds on his upper back,
    drawn to a point between the shoulder blades."""
    H = HOOD
    prims = robe_prims()

    def parts(p):
        x, y = p[:, 0], p[:, 1]
        J = robe_smooth(p, prims)
        t = clamp((H['mid'] - y) / (H['mid'] - H['tip']), 0, 1)
        tt = clamp((y - H['mid']) / (H['top'] - H['mid']), 0, 1)
        hw = (H['half'] * (1 - t ** 1.6) ** 0.8 + 0.003) * (1 - 0.3 * tt ** 2)
        a = clamp(np.abs(x) / hw, 0, 1)
        body = smooth(H['tip'] - 0.004, H['tip'] + 0.06, y) * (1 - 0.4 * smooth(H['mid'], H['top'] + 0.01, y))
        crease = 0.01 * np.exp(-(x / 0.018) ** 2) * smooth(H['tip'], H['tip'] + 0.08, y) * smooth(H['top'], H['mid'] - 0.02, y)
        puff = H['puff'] * (1 - a ** 2) ** 0.6 * body - crease
        # (its slack hanging in deep scallops, one under another)
        puff = puff - 0.0095 * pipes((y - 0.55 * np.sqrt(x ** 2 + 0.0012) + 0.012 * np.sin(x * 31 + y * 17)) / 0.071 + 0.3, 0.3) * body * smooth(1.0, 0.7, a)
        return J, hw, puff

    def hood_fn(p):
        y, z = p[:, 1], p[:, 2]
        J, hw, puff = parts(p)
        d = np.maximum(J - (H['inner'] + 0.004 + puff), H['inner'] - J)
        d = smax(d, np.abs(p[:, 0]) - hw, 0.008)
        d = smax(d, H['tip'] - y, 0.008)
        d = smax(d, y - (H['top'] + 0.02), 0.008)
        return smax(d, 0.02 - z, 0.01)

    hood = Prim(hood_fn, (-0.19, H['tip'] - 0.01, -0.02), (0.19, H['top'] + 0.04, 0.22))
    owners = [(hood, by_y([(1.62, 'chest'), (1.7, 'neck')]))]

    def details(p, n, own):
        J, hw, puff = parts(p)
        lining = smooth(H['top'] - 0.03, H['top'] - 0.012, p[:, 1]) * (p[:, 2] > 0.03)
        edge = np.minimum(hw - np.abs(p[:, 0]), (p[:, 1] - H['tip']) * 0.8)
        return np.stack([p[:, 0] / np.maximum(hw, 1e-3), edge, np.ones(len(p)), lining], 1)

    return Garment('hood', MAT['hood'], 0.0028, (-0.2, H['tip'] - 0.02, -0.04), (0.2, H['top'] + 0.05, 0.23), hood, owners, 2400, tau=0.008, details=details, outline=0.75)


def g_sash():
    """A brown sash wound round his middle under the pot belly (lower in
    front, where the belly overhangs it), knotted at his left hip, its two
    ends hanging."""
    # the band: a squashed ring, tipped down at the front
    c = V(0, SASH_Y, -0.018)
    Rm = rot_x(-0.22)

    def band_fn(p):
        q = (p - c) @ Rm
        rho = np.sqrt((q[:, 0] / 0.145) ** 2 + (q[:, 2] / 0.124) ** 2) * 0.13
        d = np.sqrt((rho - 0.13) ** 2 + (q[:, 1] / 1.9) ** 2) - 0.012
        return d

    band = Prim(band_fn, c - V(0.17, 0.08, 0.15), c + V(0.17, 0.08, 0.15))
    knot_c = V(-0.1, SASH_Y - 0.012, -0.088)
    knot = ellipsoid(knot_c, (0.024, 0.022, 0.02))
    tails = [
        stroke([knot_c + V(0.0, -0.01, -0.012), knot_c + V(-0.008, -0.09, -0.02), knot_c + V(-0.004, -0.19, -0.016)], [0.016, 0.015, 0.013]),
        stroke([knot_c + V(0.012, -0.012, -0.01), knot_c + V(0.022, -0.07, -0.022), knot_c + V(0.028, -0.14, -0.018)], [0.015, 0.014, 0.012]),
    ]

    def field(p):
        d = smin(band(p), knot(p), 0.008)
        for q in tails:
            # flattened: a band of cloth, not a rope
            d = smin(d, q(p), 0.006)
        return d

    owners = [(band, rigid('hips')), (knot, rigid('hips'))] + [(q, rigid('hips')) for q in tails]

    def details(p, n, own):
        return np.stack([own[:, 2:].sum(1), np.zeros(len(p)), np.zeros(len(p)), np.zeros(len(p))], 1)

    return Garment('sash', MAT['sash'], 0.0028, (-0.18, 0.78, -0.16), (0.18, 1.12, 0.15), field, owners, 1600, tau=0.008, details=details)


# --------------------------------------------------------------------------------
# legs, boots, hands
# --------------------------------------------------------------------------------

BOOT_X = 0.082
BOOT_CUFF = 0.17  # where the turned-down cuff sits
SOLE_H = 0.03


def g_legs():
    """Thin legs in brown leggings (the robe hides all but the shins)."""
    prims, owners = [], []
    kn = KNEE_Y
    pelvis = ellipsoid((0, 1.0, 0.005), (0.12, 0.09, 0.095))
    for s, L in SIDES:
        x = s * HIP_JOINT[0]
        w = by_y([(0.14, 'foot' + L), (0.19, 'shin' + L), (kn - 0.03, 'shin' + L), (kn + 0.025, 'thigh' + L)])
        thigh = round_cone((x, 0.99, 0.004), (x + s * 0.004, kn, 0.0), 0.05, 0.034)
        knee = ellipsoid((x + s * 0.004, kn + 0.004, -0.012), (0.026, 0.028, 0.017))
        shin = round_cone((x + s * 0.004, kn - 0.004, 0.004), (x + s * 0.008, 0.12, 0.004), 0.031, 0.025)
        prims.append((thigh, knee, shin))
        owners += [(q, w) for q in (thigh, knee, shin)]
    owners.append((pelvis, rigid('hips')))

    def field(p):
        out = pelvis(p)
        for thigh, knee, shin in prims:
            d = smin(smin(thigh(p), shin(p), 0.04), knee(p), 0.018)
            out = smin(out, d, 0.03)
        return out

    return Garment('legs', MAT['legs'], 0.0036, (-0.16, 0.08, -0.12), (0.16, 1.1, 0.12), field, owners, 1200, tau=0.012, outline=0.75)


def g_boots():
    """Old soft leather boots: a long rounded toe turned up a touch, a thin
    worn sole and low heel, the shaft rising to the ankle and its top turned
    down in a loose cuff; a strap over the instep."""
    parts, owners = [], []
    for s, L in SIDES:
        bx = s * BOOT_X

        def sole_fn(p, bx=bx):
            x, y, z = p[:, 0] - bx, p[:, 1], p[:, 2]
            px, py = np.abs(x), 0.06 - z
            r1, r2, h = 0.044, 0.05, 0.215
            b = (r1 - r2) / h
            a = math.sqrt(1 - b * b)
            k = -b * px + a * py
            d2 = np.where(k < 0, np.sqrt(px ** 2 + py ** 2) - r1, np.where(k > a * h, np.sqrt(px ** 2 + (py - h) ** 2) - r2, a * px + b * py - r1))
            yy = y - 0.035 * smooth(-0.1, -0.2, z) ** 2
            r = 0.008
            wx, wy = d2 + r, np.abs(yy - SOLE_H / 2) - SOLE_H / 2 + r
            return np.sqrt(np.maximum(wx, 0) ** 2 + np.maximum(wy, 0) ** 2) + np.minimum(np.maximum(wx, wy), 0) - r

        sole = Prim(sole_fn, (bx - 0.065, -0.01, -0.22), (bx + 0.065, 0.08, 0.12))
        foot = round_cone((bx, 0.07, 0.03), (bx, 0.058, -0.12), 0.047, 0.04)
        toebox = ellipsoid((bx, 0.058, -0.15), (0.046, 0.034, 0.058), rot_x(0.12))
        instep = round_cone((bx, 0.065, -0.09), (bx, 0.11, -0.02), 0.04, 0.042)
        heel = ellipsoid((bx, 0.07, 0.04), (0.044, 0.05, 0.034))
        shaft = round_cone((bx, 0.07, 0.006), (bx, BOOT_CUFF, 0.006), 0.046, 0.041)
        # the turned-down cuff: a loose roll, a little lower at the front
        cuff = torus_axis((bx, BOOT_CUFF - 0.008, 0.008), (0, 1, 0.25), 0.044, 0.016)
        hole = round_cone((bx, 0.1, 0.006), (bx, 0.3, 0.006), 0.032, 0.032)
        strap = torus_axis((bx, 0.082, -0.045), (0, 0.8, -0.6), 0.04, 0.006)
        parts.append((sole, foot, toebox, instep, heel, shaft, cuff, hole, strap))
        low = along(lambda p: p[:, 2], [(-0.12, 'toe' + L), (-0.075, 'foot' + L)])
        up = by_y([(0.12, 'foot' + L), (0.17, 'shin' + L)])
        owners += [(sole, low), (foot, low), (toebox, low), (instep, low), (heel, rigid('foot' + L)), (shaft, up), (cuff, up), (strap, rigid('foot' + L))]

    def field(p):
        out = np.full(len(p), 1.0)
        for sole, foot, toebox, instep, heel, shaft, cuff, hole, strap in parts:
            d = smin(sole(p), foot(p), 0.016)
            d = smin(d, toebox(p), 0.024)
            d = smin(d, instep(p), 0.03)
            d = smin(d, heel(p), 0.02)
            d = smin(d, shaft(p), 0.03)
            d = smin(d, cuff(p), 0.01)
            d = smin(d, strap(p), 0.004)
            d = smax(d, -hole(p), 0.006)
            out = np.minimum(out, d)
        return out

    def details(p, n, own):
        # x: on the cuff, y: on the strap
        return np.stack([own[:, 6] + own[:, 14], own[:, 7] + own[:, 15], np.zeros(len(p)), np.zeros(len(p))], 1)

    return Garment('boots', MAT['boot'], 0.0032, (-0.16, -0.012, -0.24), (0.16, 0.22, 0.13), field, owners, 2400, tau=0.012, details=details, outline=0.75)


def g_hand(s, L):
    """A long, bony old hand out of the bell sleeve, and its thin forearm:
    the left hanging loose, the right shut round the stick (one garment
    each, meshed finely enough for the fingers)."""
    S, E, W, dn, out = arm_frame(s)
    H = HANDS[L]
    fore = round_cone(E + 0.12 * dn, W - 0.004 * dn, 0.027, 0.0195)
    owners = [(fore, by_axis(W, dn, [(-0.03, 'fore' + L), (0.01, 'hand' + L)]))] + H.parts()
    hole = None
    if s > 0:
        # (the stick's way through the fist: the fingers' pads pressed flat
        # where they close round it)
        A, up = grip_frame()
        hole = round_cone(A - 0.09 * up, A + 0.09 * up, STAFF['r1'] + 0.0008, STAFF['r1'] + 0.0008)

    def field(p):
        d = smin(fore(p), H.field(p), 0.012)
        return smax(d, -hole(p), 0.002) if hole else d

    lo, hi = H.box()
    lo = np.minimum(lo, np.minimum(E + 0.12 * dn, W) - 0.05)
    hi = np.maximum(hi, np.maximum(E + 0.12 * dn, W) + 0.05)
    g = Garment('hand' + L, MAT['hand'], 0.0013, lo, hi, field, owners, 2800, tau=0.0009, outline=0.65)
    g.sparse = True
    return g


# --------------------------------------------------------------------------------
# the walking stick
# --------------------------------------------------------------------------------


def staff_local():
    """The stick in its own frame (tip at the origin, up +y): a long, gnarled,
    twisted shaft of old wood, kinking a little this way and that along its
    length, thickening toward a knotted knob at the top."""
    L, r0, r1 = STAFF['length'], STAFF['r0'], STAFF['r1']
    rnd = np.random.default_rng(5)
    n = 11
    pts, radii = [], []
    for k in range(n + 1):
        y = (L - 0.07) * k / n
        kink = 0.0 if k in (0, n) else (1 if k % 2 else -1) * rnd.uniform(0.004, 0.009)
        pts.append(V(kink, y, rnd.uniform(-0.004, 0.004) * (0 < k < n)))
        radii.append(r0 + (r1 - r0) * (k / n) ** 1.3 + (0.002 if k % 3 == 1 else 0))
    shaft = stroke(pts, radii)
    top = pts[-1]
    knob = ellipsoid(top + V(0.003, 0.035, 0.0), (0.03, 0.042, 0.028), rot_z(0.25))
    burl = ellipsoid(top + V(-0.016, 0.012, 0.01), (0.017, 0.02, 0.016))
    burl2 = ellipsoid(V(0.012, 0.52, -0.01), (0.014, 0.022, 0.014))

    def fn(p):
        d = shaft.fn(p)
        # twisted: shallow grooves spiralling round the shaft
        a = np.arctan2(p[:, 2], p[:, 0])
        d = d + 0.0018 * np.sin(a * 3 + p[:, 1] * 22) * smooth(0.02, 0.06, p[:, 1])
        d = smin(d, knob.fn(p), 0.02)
        d = smin(d, burl.fn(p), 0.01)
        d = smin(d, burl2.fn(p), 0.008)
        return d

    return Prim(fn, V(-0.05, -0.02, -0.05), V(0.05, L + 0.05, 0.05))


def g_staff():
    R, tip = staff_bind()
    loc = staff_local()
    st = placed(loc, R, tip)

    def details(p, n, own):
        # the stick's own coordinates (for its grain and knots)
        q = (p - tip) @ R
        return np.concatenate([q, np.zeros((len(p), 1))], 1)

    return Garment('staff', MAT['staff'], 0.0026, st.lo - 0.02, st.hi + 0.02, st, [(st, rigid('staff'))], 1700, tau=0.004, details=details)


# --------------------------------------------------------------------------------
# the volumes the simulated beard and skirt are kept off (bind space, each
# with its bone)
# --------------------------------------------------------------------------------


def r5(c):
    return {k: (round(float(v), 5) if isinstance(v, float) else [round(float(x), 5) for x in v] if isinstance(v, (list, tuple, np.ndarray)) else v) for k, v in c.items()}


def leg_colliders():
    out = []
    for s, L in SIDES:
        x = s * HIP_JOINT[0]
        out.append(dict(bone='thigh' + L, kind='cap', a=[x, 0.99, 0.004], b=[x + s * 0.004, KNEE_Y, 0.0], ra=0.054, rb=0.038))
        out.append(dict(bone='shin' + L, kind='cap', a=[x + s * 0.004, KNEE_Y, 0.004], b=[x + s * 0.008, 0.16, 0.004], ra=0.034, rb=0.048))
        out.append(dict(bone='foot' + L, kind='cap', a=[s * BOOT_X, 0.12, 0.01], b=[s * BOOT_X, 0.05, -0.08], ra=0.05, rb=0.045))
    return out


def arm_colliders(fat=0.0):
    out = []
    R_ = ROBE
    for s, L in SIDES:
        S, E, W, d, o = arm_frame(s)
        out.append(dict(bone='clav' + L, kind='cap', a=list(S - 0.01 * d), b=list(S + 0.03 * d), ra=R_['cap'] + 0.004, rb=R_['cap']))
        out.append(dict(bone='arm' + L, kind='cap', a=list(S + 0.01 * d), b=list(E), ra=0.056 + fat, rb=0.054 + fat))
        out.append(dict(bone='fore' + L, kind='cap', a=list(E), b=list(W), ra=0.05 + fat, rb=0.045 + fat))
    return out


def beard_colliders():
    """The beard hangs off his chin over his chest and belly: kept off his
    arms and legs, his neck and face, and his body."""
    R_ = ROBE
    ell = lambda b, cr, k=0.0: dict(bone=b, kind='ell', c=list(cr[0]), r=[r + k for r in cr[1]])
    out = arm_colliders() + leg_colliders()
    out.append(dict(bone='neck', kind='cap', a=[0, 1.58, 0.02], b=[0, 1.74, 0.01], ra=0.045, rb=0.045))
    out.append(ell('head', ((0, 1.84, -0.035), (0.082, 0.09, 0.085))))
    out.append(ell('head', ((0, 1.765, -0.04), (0.062, 0.03, 0.06))))
    out.append(ell('chest', R_['chest'], 0.004))
    out.append(ell('chest', R_['yoke'], 0.004))
    out.append(ell('spine', R_['belly'], 0.004))
    out.append(ell('hips', R_['waist'], 0.004))
    return [r5(c) for c in out]


def skirt_colliders():
    """The skirt hangs from his waist round his legs: kept off them, his
    boots, his seat and his belly."""
    R_ = ROBE
    out = leg_colliders()
    out.append(dict(bone='hips', kind='ell', c=[0, 0.98, 0.012], r=[0.13, 0.1, 0.108]))
    out.append(dict(bone='spine', kind='ell', c=list(R_['belly'][0]), r=[r + 0.004 for r in R_['belly'][1]]))
    out.append(dict(bone='hips', kind='ell', c=list(R_['waist'][0]), r=[r + 0.006 for r in R_['waist'][1]]))
    return [r5(c) for c in out]


def build():
    t0 = time.time()
    build_rig()
    garments = [g_head(), g_hair(), g_beard(), g_glasses(), g_robe(), g_hood(), g_sash(), g_legs(), g_boots(), g_hand(-1, 'L'), g_hand(1, 'R'), g_staff()]
    S, E, W, dn, out = arm_frame(1)
    A, up = grip_frame()
    rig = dict(
        hipY=HIP_Y, hipJoint=list(HIP_JOINT), thigh=THIGH, shin=SHIN, toe=list(TOE), chestY=CHEST_Y, headY=HEAD_Y,
        shoulder=list(SHOULDER), upperArm=UPPER_ARM, forearm=FOREARM, armRest=ARM_REST, kneeY=KNEE_Y,
        hair=[dict(name=n, dir=list((V(*piv) - V(*CRAN[0])) / np.linalg.norm(V(*piv) - V(*CRAN[0]))), **k) for n, piv, k in HAIR_BONES],
        cran=[list(CRAN[0]), list(CRAN[1])],
        # the long beard: its roots (head-space points under the jaw, by
        # column), and what it is kept off
        beardRoots=[[round(float(x), 5) for x in beard_root(u)] for u in np.linspace(-1, 1, BEARD['cols'])],
        beard=beard_colliders(),
        # the skirt: hung from round his waist, under the sash
        skirt=dict(y=SKIRT_TOP, w=0.142, back=0.118, front=0.15, z=-0.01, colliders=skirt_colliders()),
        staff=dict(STAFF, gripAt=[round(float(x), 5) for x in A]),
        hands=[HANDS['L'].rig(), HANDS['R'].rig()],
        bootX=BOOT_X, bootCuff=BOOT_CUFF, soleH=SOLE_H, sashY=SASH_Y, glasses=dict(GLASSES, half=list(GLASSES['half'])),
    )
    B.export(garments, OUT, MAT, rig, 'elder', 'elder.py')
    print(f'elder: {time.time() - t0:.1f}s')


if __name__ == '__main__':
    build()
