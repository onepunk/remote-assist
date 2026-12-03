"""Where the plugin keeps its files, and the plugin's name and version."""
import os

NAME = "remote-assist"
VERSION = "0.2.0"
RELAY = os.environ.get("REMOTE_ASSIST_RELAY", "https://relay.remote-assist.dev")


def state_dir():
    """$XDG_STATE_HOME/remote-assist or ~/.local/state/remote-assist, private to the user."""
    base = os.environ.get("XDG_STATE_HOME") or os.path.join(os.path.expanduser("~"), ".local", "state")
    return private_dir(os.path.join(base, NAME))


def private_dir(path):
    """Create path (mode 0700) if needed and refuse one that isn't ours and private."""
    os.makedirs(path, mode=0o700, exist_ok=True)
    st = os.stat(path)
    if st.st_uid != os.getuid():
        raise PermissionError("%s belongs to another user" % path)
    if st.st_mode & 0o077:
        os.chmod(path, 0o700)
    return path
