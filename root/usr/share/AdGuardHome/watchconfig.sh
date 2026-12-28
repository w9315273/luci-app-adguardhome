#!/bin/sh

PATH="/usr/sbin:/usr/bin:/sbin:/bin"
configpath="$1"
[ -n "$configpath" ] || exit 1
while :
do
	sleep 10
	if [ -f "$configpath" ]; then
		/etc/init.d/AdGuardHome do_redirect 1
		break
	fi
done
exit 0
