"""Shoes, for everyone who wears them: one sculpt, cut to each runner's own
pattern (see each runner's SHOE).

A shoe is made as a shoe is. Its last - the outline of a foot, straighter down
the inside, rounder down the outside, widest at the ball and drawn in at the
waist - is a true distance to a closed curve, so everything is offset from it
evenly: the sole stands proud of it all round, the upper rises off it and
rounds over to a ridge down the middle of the foot (low over the toes,
climbing the instep), and an ankle, lofted, stands up out of the back of that.
The ankle's cut off along its topline and hollowed out, so the foot goes down
into a shoe rather than growing out of one; a tongue stands in the front of
it; the lace stays are a layer over the tongue; and the laces are laces, laid
over the upper from eyelet to eyelet (they're the only thing here that isn't
sculpted as a field: thin tubes, a few triangles each).

Which piece each point belongs to is baked in (its detail's x, PART), and the
mesh is cut along the lines between them (build.cut_materials), so a toe cap
or a welt has a clean edge however few triangles there are; the shader only
colours them in.

A shoe's own space: u out from the middle of the body (+ the little toe's
side), y up from the road, z back from the ankle's joint (- the toes).
"""

import numpy as np

import build as B
from build import V, Garment, Prim, SIDES, along, by_y, norm, rigid, smax, smin, smooth

PART = dict(upper=0, sole=1, welt=2, toe=3, heel=4, lining=5, tongue=6, lace=7, panel=8, strap=9)

# the last's outline from the toe (0) to the heel (1), and how far it goes out
# either side of its middle, in shares of its length
LAST = dict(
    f=[0.012, 0.045, 0.1, 0.18, 0.28, 0.38, 0.5, 0.64, 0.78, 0.89, 0.96, 0.99],
    out=[0.035, 0.08, 0.122, 0.157, 0.18, 0.184, 0.168, 0.148, 0.138, 0.126, 0.09, 0.045],
    inn=[0.055, 0.1, 0.138, 0.166, 0.176, 0.16, 0.13, 0.115, 0.122, 0.12, 0.088, 0.045],
)


def curve(xs, ys):
    from scipy.interpolate import PchipInterpolator

    xs, ys = np.asarray(xs, float), np.asarray(ys, float)
    if xs[0] > xs[-1]:
        xs, ys = xs[::-1], ys[::-1]
    f = PchipInterpolator(xs, ys)
    return lambda t: f(np.clip(t, xs[0], xs[-1]))


class Last:
    """The outline of the foot from z = toe to z = heel: plan(u, z), the
    distance to it (- inside); W(z), how far in its middle is; mid(z), where
    its middle is."""

    def __init__(self, toe, heel, wide=1.0, shape=LAST):
        from scipy.interpolate import splev, splprep
        from scipy.ndimage import gaussian_filter1d, spline_filter
        from scipy.spatial import cKDTree
        from skimage.measure import points_in_poly

        L = heel - toe
        f, o, i = (np.array(shape[k]) for k in ('f', 'out', 'inn'))
        pts = np.concatenate([[[0.0 - 0.012 * L * wide, toe]], np.stack([o * L * wide, toe + f * L], 1), [[0.0, heel]], np.stack([-i * L * wide, toe + f * L], 1)[::-1]])
        pts = np.concatenate([pts, pts[:1]])
        tck, _ = splprep(pts.T, s=1e-7, per=True)
        loop = np.stack(splev(np.linspace(0, 1, 6000), tck), 1)
        self.toe, self.heel, self.L, self.loop = toe, heel, L, loop
        self.h = h = 0.001
        self.o = V(loop[:, 0].min() - 0.05, loop[:, 1].min() - 0.05)
        n = np.ceil((loop.max(0) + 0.05 - self.o) / h).astype(int) + 1
        G = np.stack(np.meshgrid(*[self.o[k] + h * np.arange(n[k]) for k in (0, 1)], indexing='ij'), -1).reshape(-1, 2)
        d, _ = cKDTree(loop).query(G)
        d = np.where(points_in_poly(G, loop[::12]), -d, d).reshape(n)
        self.grid = spline_filter(d, 3)
        zs = self.o[1] + h * np.arange(n[1])
        W, at = -d.min(0), self.o[0] + h * d.argmin(0)
        # (past the middle of the toe's and the heel's own curves there's no
        # further in to go: the upper closes over them as a dome)
        a = zs[np.argmax((zs > toe + 0.01) & (W < zs - toe - 0.0015))]
        b = zs[len(zs) - 1 - np.argmax(((zs < heel - 0.01) & (W < heel - zs - 0.0015))[::-1])]
        W = np.interp(np.clip(zs, a, b), zs, W)
        at = np.interp(np.clip(zs, a, b), zs, at)
        W, at = gaussian_filter1d(W, 6), gaussian_filter1d(at, 10)
        self.W = lambda z: np.interp(z, zs, W)
        self.mid = lambda z: np.interp(z, zs, at)

    def plan(self, u, z):
        from scipy.ndimage import map_coordinates

        return map_coordinates(self.grid, [(u - self.o[0]) / self.h, (z - self.o[1]) / self.h], order=3, mode='nearest', prefilter=False)


def seam(d, w=0.0017, deep=0.0014):
    """A stitched seam along d = 0: the little valley two pieces meet in."""
    return deep * np.exp(-((d / w) ** 2))


def ell_d(qx, qz, rx, rz):
    ex, ez = qx / rx, qz / rz
    k0 = np.sqrt(ex * ex + ez * ez)
    k1 = np.sqrt((ex / rx) ** 2 + (ez / rz) ** 2)
    return k0 * (k0 - 1) / np.maximum(k1, 1e-9)


def tube(pts, r, sides=5, flat=1.0, up=None):
    """A lace: a thin tube through points (N x 3, already close together),
    flattened against the shoe by flat, up the way out from it at each."""
    pts = np.asarray(pts, float)
    t = np.gradient(pts, axis=0)
    t /= norm(t)[:, None]
    up = np.asarray(up, float)
    a = np.cross(t, up)
    a /= np.maximum(norm(a), 1e-9)[:, None]
    b = np.cross(a, t)
    n = len(pts)
    ang = np.arange(sides) * 2 * np.pi / sides + np.pi / 2
    co, si = np.cos(ang), np.sin(ang)
    rr = np.full(n, r) * np.where((np.arange(n) == 0) | (np.arange(n) == n - 1), 0.6, 1.0)
    v = pts[:, None] + rr[:, None, None] * (a[:, None] * co[None, :, None] + flat * b[:, None] * si[None, :, None])
    m = a[:, None] * co[None, :, None] + b[:, None] * si[None, :, None] / flat
    m = m / norm(m.reshape(-1, 3)).reshape(n, sides, 1)
    f = []
    for i in range(n - 1):
        for j in range(sides):
            p, q = i * sides + j, i * sides + (j + 1) % sides
            f += [[p, p + sides, q], [q, p + sides, q + sides]]
    for i, w in ((0, 1), (n - 1, -1)):
        for j in range(1, sides - 1):
            c = i * sides
            f.append([c, c + j, c + j + 1][::w] if w > 0 else [c, c + j + 1, c + j])
    v, m, f = v.reshape(-1, 3), m.reshape(-1, 3), np.array(f)
    fn = np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]])
    flip = (fn * m[f].sum(1)).sum(1) < 0
    f[flip] = f[flip][:, ::-1]
    return v, m, f


class Shoe:
    """One runner's shoe, from its pattern S:

    x             how far out from the middle of the body it stands
    toe, heel     its ends along z; wide, its width (1 an ordinary shoe's)
    crown         (z, y) knots: the ridge down the middle of the upper
    round         how square the upper's shoulders are (2 a half circle)
    ankle         y, rx, rz, cz stations up the ankle's outside
    top           (z, y) knots: the topline it's cut off along
    hole          how thick the ankle's wall is
    pad           how far the padded collar stands out, how deep it goes down
    rim           the same for a rolled rim, all round (a rubber boot's)
    sole          (z, y) knots: the top edge of the sole
    ground        (z, y) knots: its underside - the toe's spring, the arch
    proud         how far the sole stands out: at the welt, at the ground
    lugs          pitch and depth of its tread (0 none)
    tongue        (y, z) of its top edge's middle, half width, thickness
    stay          (z, y) of the throat's foot, its half widths at the foot
                  and the top, how wide the lace stays are, how proud
    laces         rows, radius; bow, whether they're tied in one
    parts         fn(shoe, u, y, z, part) -> part: the pattern's own panels
    carve         fn(shoe, u, y, z) -> m: what its own folds and seams take
                  off the upper
    edge_at       fn(shoe, u, y, z) -> m: how far past the edge of the nearest
                  panel a point on the upper is (its detail's w, for the shader
                  to draw a line along it; without it, and on the sole, w is
                  how far across the shoe)
    bend          z where the toes bend, and how gradually
    shin          y between which it goes from the foot to the shin (boots)
    """

    def __init__(self, S):
        self.S = S
        self.last = Last(S['toe'], S['heel'], S.get('wide', 1.0))
        k = lambda key: curve(*zip(*S[key]))
        self.crown, self.topline, self.sole_top, self.ground = k('crown'), k('top'), k('sole'), k('ground')
        A = S['ankle']
        self.ank = [curve(A['y'], A[c]) for c in ('rx', 'rz', 'cz')]
        self.hi = max(A['y'])

    # ---- its surfaces, in its own space (u, y, z)

    def foot(self, u, y, z):
        """The upper over the foot: rounded over from the last's edge to its
        ridge."""
        S, L = self.S, self.last
        W = L.W(z)
        q = np.maximum(1 + L.plan(u, z) / W, 0)
        yb = self.sole_top(z) - 0.012
        # (the ridge runs over the big toe, not down the middle)
        H = np.maximum(self.crown(z) - yb, 0.012) * (1 - S.get('tilt', 0.09) * np.clip((u - L.mid(z)) / W, -1, 1))
        h = np.maximum((y - yb) / H, 0)
        n = S.get('round', 2.3)
        f = np.maximum(q ** n + h ** n, 1e-9) ** (1 / n)
        g = np.sqrt((q ** (n - 1) / W) ** 2 + (h ** (n - 1) / H) ** 2) * f ** (1 - n)
        d = (f - 1) / np.maximum(g, 0.35 / np.maximum(W, H))
        return smax(d, yb - y, 0.004)

    def ankle(self, u, y, z):
        rx, rz, cz = (c(y) for c in self.ank)
        return smax(ell_d(u, z - cz, rx, rz), self.sole_top(z) - 0.012 - y, 0.004)

    def hole(self, u, y, z):
        t = self.S['hole']
        rx, rz, cz = (c(y) for c in self.ank)
        # (deep enough that there's a leg in it all the way down)
        return smax(ell_d(u, z - cz, rx - t, rz - t), self.S.get('floor', 0.07) - y, 0.01)

    def throat(self, u, y, z):
        """How far from the middle of the lacing a point is, over the half
        width of the gap there; and how far up it (0 its foot, 1 the top)."""
        T = self.S['stay']
        z0, y0 = T['at']
        z1 = self.ank[2](self.topline(-1.0)) - self.ank[1](self.topline(-1.0))
        y1 = self.topline(z1)
        d = np.array([z1 - z0, y1 - y0])
        up = ((z - z0) * d[0] + (y - y0) * d[1]) / (d @ d)
        half = T['half'][0] + (T['half'][1] - T['half'][0]) * np.clip(up, 0, 1)
        return np.abs(u - self.last.mid(np.minimum(z, 0)) * np.clip(1 - up, 0, 1)), half, up

    def upper(self, u, y, z):
        S = self.S
        d = smin(self.foot(u, y, z), self.ankle(u, y, z), S.get('blend', 0.03))
        if 'carve' in S:
            d = d + S['carve'](self, u, y, z)
        if 'stay' in S:
            T = S['stay']
            a, half, up = self.throat(u, y, z)
            on = smooth(half - 0.0012, half + 0.0012, a) * smooth(half + T['wide'] + 0.003, half + T['wide'], a)
            front = smooth(0.0, -0.012, z - self.ank[2](y))
            d = d - T['proud'] * on * smooth(-0.1, -0.02, up) * front
        if S.get('pad'):
            p, deep = S['pad']
            d = d - p * np.exp(-(((y - self.topline(z) + deep) / deep) ** 2)) * smooth(-0.07, -0.03, z)
        if S.get('rim'):
            p, deep = S['rim']
            d = d - p * smooth(deep + 0.0012, deep - 0.0012, self.topline(z) - y)
        d = smax(d, y - self.topline(z), 0.003)
        return smax(d, -self.hole(u, y, z), 0.003)

    def tongue(self, u, y, z):
        """A leaf standing in the front of the opening, curled round the
        ankle."""
        y1, z1, half, t = self.S['tongue']
        cz = self.ank[2](y1)
        lean = self.S.get('lean', 0.35)
        r = cz - z1
        q = np.sqrt((u * 0.9) ** 2 + (z - cz + lean * (y - y1)) ** 2)
        d = np.abs(q - r) - t
        d = smax(d, z - cz + 0.3 * r, 0.004)
        d = smax(d, np.sqrt(np.maximum(np.abs(u) - half + 0.01, 0) ** 2 + np.maximum(y - y1 + 0.01, 0) ** 2) - 0.01, 0.003)
        return smax(d, y1 - 0.075 - y, 0.004)

    def sole(self, u, y, z):
        S, L = self.S, self.last
        g, top = self.ground(z), self.sole_top(z)
        k = np.clip((y - g) / np.maximum(top - g, 0.004), 0, 1)
        d = L.plan(u, z) - (S['proud'][1] + (S['proud'][0] - S['proud'][1]) * k)
        if S.get('line'):
            # (a groove round it, between the midsole and what it stands on)
            at, w = S['line']
            d = d + w * np.exp(-(((k - at) / 0.07) ** 2))
        if S.get('lugs'):
            pitch, deep = S['lugs']
            # (cut in from the edge, square to it: along the shoe down its
            # sides, across it at its ends)
            e = np.clip(np.minimum(z - L.toe, L.heel - z) / 0.03, 0, 1)
            w = np.maximum(np.sin(2 * np.pi * z / pitch), 0) ** 0.5 * e + np.maximum(np.sin(2 * np.pi * u / pitch), 0) ** 0.5 * (1 - e)
            d = d + deep * w * smooth(0.45, 0.3, k)
        r = S.get('edge', 0.004)
        wx, wy = d + r, np.abs(y - (g + top) / 2) - (top - g) / 2 + r
        return np.sqrt(np.maximum(wx, 0) ** 2 + np.maximum(wy, 0) ** 2) + np.minimum(np.maximum(wx, wy), 0) - r

    def field(self, u, y, z):
        d = np.minimum(self.upper(u, y, z), 1.0)
        if 'tongue' in self.S:
            d = smin(d, self.tongue(u, y, z), 0.0025)
        if 'extra' in self.S:
            d = smin(d, self.S['extra'](self, u, y, z), 0.004)
        return smin(d, self.sole(u, y, z), 0.0015)

    # ---- which piece is which

    def part(self, u, y, z):
        S = self.S
        out = np.zeros(len(u), int)
        up = self.upper(u, y, z)
        if 'parts' in S:
            out = S['parts'](self, u, y, z, out)
        if 'stay' in S:
            a, half, k = self.throat(u, y, z)
            front = z < self.ank[2](y) - 0.006
            out = np.where((a < half) & (k > -0.03) & front, PART['tongue'], out)
        out = np.where(self.hole(u, y, z) < 0.0012, PART['lining'], out)
        if 'tongue' in S:
            out = np.where(self.tongue(u, y, z) < up - 0.0002, PART['tongue'], out)
        if 'extra' in S:
            out = np.where(S['extra'](self, u, y, z) < up - 0.0002, PART['strap'], out)
        sole = self.sole(u, y, z) < up
        g, top = self.ground(z), self.sole_top(z)
        k = (y - g) / np.maximum(top - g, 0.004)
        return np.where(sole, np.where(k > S.get('line', (0.45, 0))[0], PART['welt'], PART['sole']), out)

    # ---- its laces

    def onto(self, u, y, z, lift):
        """Points on the upper under (u, y, z), coming at it from outside
        along the way the instep faces, lifted off it by lift; and the way
        out from it at each."""
        F = lambda p: smin(self.upper(p[:, 0], p[:, 1], p[:, 2]), self.tongue(p[:, 0], p[:, 1], p[:, 2]), 0.0025) if 'tongue' in self.S else self.upper(p[:, 0], p[:, 1], p[:, 2])
        p = np.stack([u, y, z], 1)
        z0, y0 = self.S['stay']['at']
        d = V(0, -0.75, 0.66)
        p = p - 0.03 * d
        for _ in range(60):
            p = p + d * np.clip(F(p) * 0.8, -0.003, 0.003)[:, None]
        n = B.gradient(F, p)
        return p + n * np.asarray(lift, float).reshape(-1, 1), n

    def lacing(self):
        S = self.S
        rows, r = S['laces']
        T = S['stay']
        z0, y0 = T['at']
        z1 = self.ank[2](self.topline(-1.0)) - self.ank[1](self.topline(-1.0))
        y1 = float(self.topline(z1))
        ks = np.linspace(T.get('from', 0.06), T.get('to', 0.9), rows)
        half = lambda k: T['half'][0] + (T['half'][1] - T['half'][0]) * k + T['wide'] * 0.42
        ridge = lambda k: (y0 + (y1 - y0) * k + 0.01, z0 + (z1 - z0) * k - 0.004)
        mid = lambda k: self.last.mid(np.minimum(ridge(k)[1], 0)) * (1 - k)
        tubes = []

        def run(k0, k1, s0, s1, over, n=7):
            t = np.linspace(0, 1, n)
            k = k0 + (k1 - k0) * t
            u = mid(k) + (s0 + (s1 - s0) * t) * half(k)
            y, z = ridge(k)
            hump = np.sin(np.pi * t)
            p, m = self.onto(u, y, z, r * (0.15 + 0.75 * hump + over * np.exp(-(((t - 0.5) / 0.16) ** 2))))
            tubes.append(tube(p, r, S.get('lace_sides', 5), 0.75, m))

        run(ks[0], ks[0], -1, 1, 0)
        for i in range(rows - 1):
            if S.get('bars'):
                run(ks[i + 1], ks[i + 1], -1, 1, 0)
            else:
                run(ks[i], ks[i + 1], -1, 1, 0)
                run(ks[i], ks[i + 1], 1, -1, 1.3)
        if S.get('bow'):
            # a bow: two loops falling to either side of the knot, two ends
            k = ks[-1] + 0.03
            y, z = ridge(k)
            c, m = self.onto(V(mid(k)), V(y), V(z), V(r * 1.6))
            c, m, b = c[0], m[0], S['bow']
            f = V(0, -0.35, -0.94)
            for s in (-1, 1):
                w = V(s, 0, 0)
                loop = [c, c + b * (0.5 * w + 0.34 * m), c + b * (0.98 * w + 0.22 * m + 0.05 * f), c + b * (1.02 * w - 0.12 * m + 0.3 * f), c + b * (0.55 * w + 0.02 * m + 0.2 * f), c]
                end = [c, c + b * (0.3 * w + 0.12 * m + 0.42 * f), c + b * (0.62 * w - 0.05 * m + 0.85 * f)]
                for q, n in ((loop, 11), (end, 5)):
                    x = curve3(q, n)
                    tubes.append(tube(x, r, S.get('lace_sides', 5), 0.8, np.repeat(m[None], n, 0)))
            tubes.append(tube(np.stack([c - V(1.5 * r, 0, 0), c, c + V(1.5 * r, 0, 0)]), r * 1.5, 5, 0.9, np.repeat(m[None], 3, 0)))
        V_, N_, F_, k = [], [], [], 0
        for v, m, f in tubes:
            V_.append(v), N_.append(m), F_.append(f + k)
            k += len(v)
        return np.concatenate(V_), np.concatenate(N_), np.concatenate(F_)


def curve3(pts, n):
    """n points along a smooth curve through pts."""
    from scipy.interpolate import CubicSpline

    pts = np.array(pts, float)
    t = np.concatenate([[0], np.cumsum(norm(np.diff(pts, axis=0)))])
    return CubicSpline(t, pts)(np.linspace(0, t[-1], n))


def make_shoes(S, mat, h=0.0022, target=4000, outline=0.6, name='shoes'):
    """Both of a runner's shoes, as a garment."""
    shoe = Shoe(S)
    x, z0, z1 = S['x'], S['toe'] - 0.02, S['heel'] + 0.02
    top = max(max(y for _, y in S['top']), S['tongue'][0] if 'tongue' in S else 0) + S.get('over', 0.0) + 0.012
    half = max(np.abs(shoe.last.loop[:, 0]).max() + max(S['proud']), float(np.max(S['ankle']['rx']))) + S.get('spare', 0.008)
    local = lambda p, s: ((p[:, 0] - s * x) * s, p[:, 1], p[:, 2])
    bend, soft = S['bend']
    prims, owners = [], []
    for s, L in SIDES:
        low = along(lambda p: p[:, 2], [(bend - soft, 'toe' + L), (bend + soft, 'foot' + L)])
        up = by_y([(S['shin'][0], 'foot' + L), (S['shin'][1], 'shin' + L)]) if 'shin' in S else rigid('foot' + L)
        lo, hi = V(s * x - half, -0.008, z0), V(s * x + half, top, z1)
        prims.append(Prim(lambda p, s=s: shoe.field(*local(p, s)), lo, hi))
        owners += [(Prim(lambda p, s=s: np.minimum(shoe.foot(*local(p, s)), shoe.sole(*local(p, s))), lo, hi), low), (Prim(lambda p, s=s: shoe.ankle(*local(p, s)), lo, hi), up)]

    def field(p):
        s = np.where(p[:, 0] < 0, -1.0, 1.0)
        return shoe.field((p[:, 0] - s * x) * s, p[:, 1], p[:, 2])

    across = S.get('edge_at') or (lambda k, u, y, z: u * 10)

    def details(p, n, own):
        s = np.where(p[:, 0] < 0, -1.0, 1.0)
        u, y, z = (p[:, 0] - s * x) * s, p[:, 1], p[:, 2]
        g, t = shoe.ground(z), shoe.sole_top(z)
        # x: which piece (PART); y: how far up the sole; z, w: its own place
        # along the last (0 the toe .. 1 the heel) and across it
        k = shoe.part(u, y, z)
        w = np.where((k == PART['sole']) | (k == PART['welt']), u * 10, across(shoe, u, y, z))
        return np.stack([k.astype(float), np.clip((y - g) / np.maximum(t - g, 0.004), 0, 1.5), (z - shoe.last.toe) / shoe.last.L, w], 1)

    g = Garment(name, mat, h, (-x - half, -0.008, z0), (x + half, top, z1), field, owners, target, tau=S.get('tau', 0.012), details=details, outline=outline)
    g.parts = 0
    if 'laces' in S:
        v, n, f = shoe.lacing()
        vs, ns, fs = [], [], []
        for k, (s, _) in enumerate(SIDES):
            m = V(s, 1, 1)
            vs.append(v * m + V(s * x, 0, 0)), ns.append(n * m), fs.append((f if s > 0 else f[:, ::-1]) + k * len(v))
        det = np.zeros((2 * len(v), 4))
        det[:, 0] = PART['lace']
        g.add = (np.concatenate(vs), np.concatenate(ns), np.concatenate(fs), det)
    g.shoe = shoe
    return g
