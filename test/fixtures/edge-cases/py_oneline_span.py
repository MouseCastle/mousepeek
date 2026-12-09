"""Module docstring mentioning helper_one as text only."""

def helper_one(x: int) -> int: return x + 1

def main_runner(y: int) -> int:
    """Runs helper_one safely."""
    # helper_one comment mention
    val = helper_one(y)
    return val * 2

class SmallCtx(BaseCtx, TrackMixin):
    flag: bool = True

def after_class(z: int) -> int:
    return z - 1
