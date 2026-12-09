from typing import overload, Callable

@overload
def Runner(fn: Callable) -> Callable: ...
@overload
def Runner(fn: None = None) -> Callable: ...
def Runner(fn=None):
    return fn
