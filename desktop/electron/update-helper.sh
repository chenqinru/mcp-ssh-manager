#!/bin/sh
set -eu
umask 077

parent_pid=$1
kind=$2
target=$3
artifact=$4
expected_hash=$5
expected_size=$6
expected_identity=$7
temp_dir=$8
target_dir=${target%/*}

work_dir=
previous=
replacement_identity=
restart_allowed=0
replacement_started=0
committed=0

fail() {
  echo "Update failed: $*" >&2
  exit 1
}

start_app() {
  if [ "$kind" = mac ]; then
    /usr/bin/open -n "$target"
    return
  fi
  "$target" &
  app_pid=$!
  # A failed executable normally exits immediately. Preserve the old image
  # until this first start has had a chance to fail.
  /bin/sleep 2
  if ! kill -0 "$app_pid" 2>/dev/null; then
    wait "$app_pid"
  fi
}

restore() {
  if [ -e "$target" ] || [ -L "$target" ]; then
    found=$(file_identity "$target") || return 1
    [ "$found" != "$expected_identity" ] || return 0
    [ "$found" = "$replacement_identity" ] || return 1
  fi
  if [ "$kind" = mac ]; then
    if [ -e "$target" ]; then
      /bin/mv -fh "$target" "$work_dir/failed.app" || return 1
    fi
    /bin/mv -fh "$previous" "$target"
  else
    /bin/mv -fT "$previous" "$target"
  fi
}

cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  if [ "$committed" -eq 0 ] && [ "$restart_allowed" -eq 1 ]; then
    if [ "$replacement_started" -eq 1 ] && [ -e "$previous" ]; then
      if restore; then
        echo "Restored the previous installation."
      else
        echo "Could not restore the previous installation. Backup retained at $previous" >&2
        work_dir=
        restart_allowed=0
      fi
    fi
    if [ "$restart_allowed" -eq 1 ]; then
      start_app || echo 'Could not restart the previous application.' >&2
    fi
  fi
  if [ -n "$work_dir" ]; then
    /bin/rm -rf "$work_dir" || :
  fi
  /bin/rm -rf "$temp_dir" || :
  exit "$status"
}

verify_file() {
  file=$1
  [ -f "$file" ] && [ ! -L "$file" ] || fail 'the staged update is missing'
  size=$(/usr/bin/wc -c < "$file") || fail 'could not read the staged update'
  if [ "$kind" = mac ]; then
    digest=$(/usr/bin/shasum -a 256 < "$file") || fail 'could not hash the staged update'
  else
    digest=$(/usr/bin/sha256sum < "$file") || fail 'could not hash the staged update'
  fi
  [ "$size" -eq "$expected_size" ] && [ "${digest%% *}" = "$expected_hash" ] ||
    fail 'the staged update no longer matches the release checksum'
}

file_identity() {
  file=$1
  [ ! -L "$file" ] || return 1
  if [ "$kind" = mac ]; then
    /usr/bin/stat -f '%d:%i' "$file"
  else
    /usr/bin/stat -c '%d:%i' "$file"
  fi
}

trap cleanup EXIT
trap 'fail "the helper was interrupted"' HUP INT TERM

echo 'Waiting for the application to quit before installing the update.'
attempt=0
while kill -0 "$parent_pid" 2>/dev/null; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 120 ] || fail 'the application did not exit within two minutes'
  /bin/sleep 1
done

[ "$(file_identity "$target")" = "$expected_identity" ] || fail 'the installation changed before restart'
restart_allowed=1
verify_file "$artifact"
# The original and replacement live on the same filesystem so a final rename
# never turns into a partial copy of an application at its installed path.
work_dir=$(/usr/bin/mktemp -d "$target_dir/.ssh-manager-update.XXXXXXXX") ||
  fail 'could not stage the replacement next to the installed application'
previous="$work_dir/previous"

case "$kind" in
  mac)
    next="$work_dir/SSH Manager.app"
    /usr/bin/ditto -x -k "$artifact" "$work_dir" || fail 'could not stage the application bundle'
    [ -d "$next" ] && [ ! -L "$next" ] || fail 'the verified archive did not produce an application bundle'
    /usr/bin/xattr -dr com.apple.quarantine "$next" || fail 'could not clear quarantine on the verified bundle'
    replacement_identity=$(file_identity "$next") || fail 'could not inspect the replacement application'
    [ "$(file_identity "$target")" = "$expected_identity" ] || fail 'the installation changed while staging'
    replacement_started=1
    /bin/mv -fh "$target" "$previous" || fail 'could not back up the previous application'
    [ ! -e "$target" ] && [ ! -L "$target" ] || fail 'the installed path was recreated unexpectedly'
    /bin/mv -fh "$next" "$target" || fail 'could not replace the application bundle'
    ;;
  appimage)
    next="$work_dir/replacement.AppImage"
    /bin/cp "$artifact" "$next" || fail 'could not stage the AppImage'
    verify_file "$next"
    /bin/chmod 755 "$next" || fail 'could not make the replacement executable'
    /bin/ln "$target" "$previous" || /bin/cp -p "$target" "$previous" ||
      fail 'could not back up the previous AppImage'
    replacement_identity=$(file_identity "$next") || fail 'could not inspect the replacement AppImage'
    [ "$(file_identity "$target")" = "$expected_identity" ] || fail 'the installation changed while staging'
    replacement_started=1
    /bin/mv -fT "$next" "$target" || fail 'could not replace the AppImage'
    ;;
  *) fail 'unsupported update target' ;;
esac

start_app || fail 'could not start the installed update'
committed=1
echo 'The update was installed and launched.'
