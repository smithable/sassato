# Makes the closed copy's own root and enters it. run.mjs starts this in new user, mount, process, network, IPC, UTS and
# control group namespaces, with an empty environment but for MARK and SIZE. Standard input is the caller's lifeline; 3 is the
# candidate's source, 4 its build tools and 5 this folder's files, as tar archives; 6 the plan, 7 the steps, 8 node.
set -euo pipefail
export PATH=/usr/bin:/usr/sbin
umask 022
root=/mnt
stand_in() { mount --bind /opt/stand-in.mjs "$1"; mount -o remount,bind,ro,nosuid,nodev "$1"; }
mount --make-rprivate /
mount -t tmpfs -o "size=$SIZE,mode=755,nosuid,nodev" "$MARK" "$root"
cd "$root"
mkdir -p usr/lib etc proc dev tmp rehearsal opt/bin old
ln -s usr/bin bin; ln -s usr/bin sbin; ln -s usr/lib lib; ln -s usr/lib64 lib64
# The system's programs and libraries, by name and read-only. Nothing else of the machine is mounted.
for path in /usr/bin /usr/lib64 /usr/lib/*-linux-gnu /usr/lib/python3* /usr/lib/git-core /usr/lib/cargo /usr/share/git-core /usr/share/terminfo /etc/alternatives; do
  [ -d "$path" ] || continue
  mkdir -p "$root$path"
  mount --bind "$path" "$root$path"
  mount -o remount,bind,ro,nosuid,nodev "$root$path"
done
mount -t tmpfs -o "size=$SIZE,mode=700,nosuid,nodev" "$MARK" rehearsal
mount -t tmpfs -o "size=$SIZE,mode=1777,nosuid,nodev" "$MARK" tmp
mount -t proc -o nosuid,nodev,noexec proc proc
mount -t tmpfs -o size=64k,mode=755,nosuid "$MARK" dev
mkdir dev/pts dev/shm
for node in null zero full random urandom tty; do : > "dev/$node"; mount --bind "/dev/$node" "dev/$node"; done
mount -t devpts -o newinstance,ptmxmode=0666,mode=620,nosuid,noexec devpts dev/pts
mount -t tmpfs -o "size=$SIZE,mode=1777,nosuid,nodev" "$MARK" dev/shm
ln -s pts/ptmx dev/ptmx; ln -s /proc/self/fd dev/fd; ln -s fd/0 dev/stdin; ln -s fd/1 dev/stdout; ln -s fd/2 dev/stderr
mount -o remount,bind,ro,nosuid dev
pivot_root . old
cd /
umount -l /old
rmdir /old
# The machine's files are out of reach from here on, and only now is anything of the candidate unpacked.
export PATH=/usr/bin
python3 -I -c 'import socket; socket.sethostname("rehearsal")'
echo 'rehearsal:x:1000:1000::/rehearsal/home:/bin/sh' > /etc/passwd
echo 'rehearsal:x:1000:' > /etc/group
cat <&8 > /opt/bin/node
tar -xf - -C /opt --no-same-owner <&5
cat <&6 > /opt/plan.json
cat <&7 > /opt/steps.mjs
mkdir -p /rehearsal/{home,run,out,answers,candidate}
tar -xf - -C /rehearsal/candidate --no-same-owner <&3
mkdir /rehearsal/candidate/node_modules
tar -xf - -C /rehearsal/candidate/node_modules --no-same-owner <&4
exec 3<&- 4<&- 5<&- 6<&- 7<&- 8<&-
# Programs that reach a provider, GitHub, the cloud, the machine's services or another machine: a stand-in, first on the
# PATH and in the place of the real one. Git's own is kept aside for the stand-in alone.
cp /usr/bin/git /opt/git
chmod 755 /opt/bin/node /opt/stand-in.mjs
while read -r name; do
  ln -s ../stand-in.mjs "/opt/bin/$name"
  real=$(realpath -e "/usr/bin/$name" 2>/dev/null || true)
  case "$real" in /usr/*) stand_in "$real" ;; esac
done < /opt/stand-ins.txt
[ -L /usr/lib/git-core/git ] || stand_in /usr/lib/git-core/git
printf '#!/bin/sh\nexec /opt/bin/node /rehearsal/candidate/node_modules/typescript/bin/tsc "$@"\n' > /opt/bin/tsc
printf '#!/bin/sh\nexec /opt/bin/node /rehearsal/candidate/bin/sassato.js "$@"\n' > /opt/bin/sassato
chmod 755 /opt/bin/tsc /opt/bin/sassato; ln -s sassato /opt/bin/sas
mount -o remount,bind,ro,nosuid,nodev /
# An ordinary user without any privilege from here on: a second user namespace owns none of the mounts above.
exec env -i PATH=/opt/bin:/usr/bin HOME=/rehearsal/home LANG=C.UTF-8 TERM=dumb XDG_RUNTIME_DIR=/rehearsal/run \
  unshare --user --map-user=1000 --map-group=1000 --keep-caps -- \
  setpriv --no-new-privs --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- \
  python3 -I /opt/init.py
