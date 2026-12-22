import assert from 'node:assert/strict';
const { refusal } = await import(new URL('../server/tools.ts', import.meta.url).href);
const allowed = [
  // the commands that were wrongly refused, verbatim shape
  `K=/home/user/keys/vps; ssh -i $K -o BatchMode=yes root@203.0.113.10 'dnf check 2>/dev/null | tail -2; echo ---REBOOT---; [ -f /var/run/reboot-required ] && echo yes || (needs-restarting -r 2>/dev/null; echo "needed")'`,
  `ssh root@203.0.113.10 'sudo reboot'`,
  `ssh -i key root@host reboot`,
  `ls /var/run/reboot-required 2>/dev/null || echo no-reboot-flag`,
  `grep -i reboot /var/log/messages | tail`,
  `echo "a reboot is needed for the new kernel"`,
  `journalctl --list-boots | head`,
  `sudo fdisk -l`, `parted /dev/sda print`, `sfdisk --dump /dev/nvme0n1`, `wipefs /dev/sdb`,
  `rm -rf ./build`, `rm -rf /tmp/foo`, `sudo nixos-rebuild switch`, `systemctl status sshd`,
  `pkill -f firefox`, `kill 999999`, `dd if=/dev/sda of=disk.img bs=1M count=1`, `shutdown -c`,
  `cat ~/.config/ankr/node.json`, `ls ~/ankr/workspaces`,
];
const refused = [
  [`sudo reboot`, /reboot this machine/], [`reboot`, /reboot/], [`sudo -n poweroff`, /power off/], [`/run/current-system/sw/bin/reboot`, /reboot/],
  [`echo bye && sudo systemctl reboot`, /reboot/], [`shutdown -h now`, /power off/], [`sudo init 0`, /power off/], [`systemctl suspend`, /suspend/],
  [`sudo mkfs.ext4 /dev/sdb1`, /formats/], [`sudo wipefs -a /dev/sdb`, /erases/], [`sudo fdisk /dev/sda`, /repartitions/],
  [`sudo dd if=x.img of=/dev/sda bs=4M`, /raw/], [`cat x > /dev/nvme0n1`, /raw/],
  [`rm -rf ~`, /whole filesystem/], [`sudo rm -rf --no-preserve-root /`, /whole filesystem/], [`rm -fr /etc`, /whole filesystem/],
  [`pkill -f ankrd`, /stop Ankr/], [`kill $(pgrep -f dist-node/ankrd.mjs)`, /stop Ankr/], [`systemctl --user restart ankr`, /stop Ankr/], [`kill -9 ${process.pid}`, /stop Ankr/],
  [`cat ~/ankr/memory/USER.md`, /memory/], [`:(){ :|:& };:`, /fork bomb/],
];
for (const c of allowed) assert.equal(refusal(c), null, `should be allowed: ${c}`);
for (const [c, re] of refused) assert.match(refusal(c) ?? 'ALLOWED', re, `should be refused: ${c}`);
console.log(`refusal: ${allowed.length} allowed, ${refused.length} refused, all as intended`);
