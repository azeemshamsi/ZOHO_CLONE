#!/usr/bin/env bash
# Read-only checks printed in the test deploy log: DNS for ordexago.com from several resolvers and its own
# name servers, disk space, and the web server's upload size / timeout settings. Changes nothing.
set +e
command -v dig >/dev/null || sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq dnsutils >/dev/null 2>&1

echo "== DIAG DNS"
NS=$(dig +short NS ordexago.com @a.gtld-servers.net +norecurse 2>/dev/null; dig +noall +authority NS ordexago.com @a.gtld-servers.net +norecurse | awk '{print $5}')
NS=$(echo "$NS" | sort -u | grep -v '^$')
echo "delegation (.com servers): $(echo $NS)"
echo "DS at .com: $(dig +short DS ordexago.com @a.gtld-servers.net +norecurse)"
for name in ordexago.com www.ordexago.com test.ordexago.com; do
  for t in A AAAA; do
    for r in 8.8.8.8 1.1.1.1 9.9.9.9; do
      out=$(dig +time=4 +tries=1 @$r $name $t +dnssec 2>&1)
      st=$(echo "$out" | sed -n 's/.*status: \([A-Z]*\).*/\1/p' | head -1)
      ans=$(echo "$out" | awk '$4=="'$t'"||$4=="CNAME"{print $4" "$5}' | tr '\n' ' ')
      ede=$(echo "$out" | grep -i "EDE" | head -1)
      echo "$name $t @$r: $st $ans $ede"
    done
    for n in $NS; do
      out=$(dig +time=4 +tries=1 @$n $name $t +norecurse 2>&1)
      st=$(echo "$out" | sed -n 's/.*status: \([A-Z]*\).*/\1/p' | head -1)
      fl=$(echo "$out" | sed -n 's/.*flags: \([a-z ]*\);.*/\1/p' | head -1)
      ans=$(echo "$out" | awk '$4=="'$t'"||$4=="CNAME"{print $4" "$5}' | tr '\n' ' ')
      echo "$name $t @$n: $st [$fl] $ans"
    done
  done
done
for t in SOA NS MX TXT CAA DNSKEY; do
  for n in $(echo $NS | awk '{print $1}'); do
    out=$(dig +time=4 +tries=1 @$n ordexago.com $t +norecurse 2>&1)
    echo "ordexago.com $t @$n: $(echo "$out" | sed -n 's/.*status: \([A-Z]*\).*/\1/p' | head -1) $(echo "$out" | awk '$4=="'$t'"{$1=$2=$3="";print}' | tr '\n' '|' | cut -c1-300)"
  done
  echo "ordexago.com $t @8.8.8.8: $(dig +short @8.8.8.8 ordexago.com $t | tr '\n' '|' | cut -c1-300)"
done
echo "-- types that resolvers ask for (CAA: certificates; HTTPS/type65: browsers), 3 tries each"
for name in ordexago.com www.ordexago.com test.ordexago.com; do
  for t in CAA TYPE65 TXT MX SOA; do
    line="$name $t:"
    for n in $NS; do
      for i in 1 2 3; do line="$line $(dig +time=3 +tries=1 @$n $name $t +norecurse 2>&1 | sed -n 's/.*status: \([A-Z]*\).*/\1/p' | head -1 | cut -c1-4)"; done
      line="$line $(dig +tcp +time=3 +tries=1 @$n $name $t +norecurse 2>&1 | sed -n 's/.*status: \([A-Z]*\).*/\1/p' | head -1 | cut -c1-4)(tcp) |"
    done
    for r in 8.8.8.8 1.1.1.1 9.9.9.9; do line="$line $r:$(dig +time=4 +tries=1 @$r $name $t 2>&1 | sed -n 's/.*status: \([A-Z]*\).*/\1/p' | head -1)"; done
    echo "$line"
  done
done
echo "-- record inventory via 8.8.8.8 (to copy if the DNS moves)"
for q in "ordexago.com A" "ordexago.com MX" "ordexago.com TXT" "www.ordexago.com CNAME" "www.ordexago.com A" "test.ordexago.com A" "_dmarc.ordexago.com TXT" "titan1._domainkey.ordexago.com TXT" "titan._domainkey.ordexago.com TXT" "mail._domainkey.ordexago.com TXT" "brevo1._domainkey.ordexago.com CNAME" "brevo2._domainkey.ordexago.com CNAME" "send.ordexago.com CNAME" "r.send.ordexago.com CNAME" "img.send.ordexago.com CNAME" "brevo1._domainkey.ordexago.com TXT" "default._domainkey.ordexago.com TXT" "google._domainkey.ordexago.com TXT" "autodiscover.ordexago.com CNAME" "mail.ordexago.com CNAME" "mail.ordexago.com A" "webmail.ordexago.com CNAME" "ftp.ordexago.com A" "api.ordexago.com A"; do
  set -- $q
  ans=$(dig +short +time=4 @8.8.8.8 $1 $2 | sed 's/\(.\{60\}\).*/\1…/' | tr '\n' ' ')
  [ -n "$ans" ] && echo "  $1 $2 → $(echo "$ans" | sed -E 's/[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/(ip)/g')"
done
echo "-- sites answer over HTTPS:"
for h in ordexago.com www.ordexago.com test.ordexago.com; do echo "  $h → $(curl -s -o /dev/null -m 15 -w '%{http_code} (cert ok: %{ssl_verify_result}=0)' https://$h/ 2>&1)"; done
echo "-- certificates (renewal checks CAA):"
sudo certbot certificates 2>/dev/null | grep -E "Certificate Name|Domains|Expiry" || true
sudo grep -h "CAA\|caa" /var/log/letsencrypt/letsencrypt.log* 2>/dev/null | tail -5 || true
echo "-- 1.1.1.1 full answer for ordexago.com A:"
dig +time=4 +tries=1 @1.1.1.1 ordexago.com A | sed -n '/HEADER/,/SERVER/p' | grep -v '^$' | head -25
echo "-- trace:"
dig +trace +time=4 ordexago.com A 2>&1 | grep -vE '^;|^$|RRSIG' | head -40

echo "== DIAG DISK"
df -hT -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null
lsblk -o NAME,SIZE,TYPE,MOUNTPOINT 2>/dev/null | head -20
sudo du -sh /var/lib/mongodb /opt/ordexago /opt/ordexago-test 2>/dev/null
echo "memory: $(free -m | awk '/Mem:/ {print $2" MB total, "$7" MB available"}')"

echo "== DIAG NGINX (size and timeout settings)"
sudo grep -HnE 'client_max_body_size|proxy_read_timeout|proxy_send_timeout|client_body_timeout|proxy_request_buffering|client_body_buffer_size|server_name' /etc/nginx/nginx.conf /etc/nginx/sites-enabled/* 2>/dev/null
echo "== DIAG END"
