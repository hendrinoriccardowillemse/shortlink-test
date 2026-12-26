from glob import glob
from os.path import basename, dirname, join

# Checkov loads custom checks through this list.
__all__ = [basename(path)[:-3] for path in glob(join(dirname(__file__), "*.py")) if not path.endswith("__init__.py")]
