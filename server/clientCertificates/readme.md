# How these self-signed certs were generated

These certificates are for local testing and demonstrations only. They are valid for 10 years so the
test suites don't break when they expire. Don't use them in production.

The `.p12` export password is read from `P12_PASSWORD`. The `.p12` files in this repository use an empty
password (`export P12_PASSWORD=`).

## Generating the server certificate authority, expiring in 10 years
```
cd client-registry/server/serverCertificates
openssl req -nodes -new -x509 -days 3650 -keyout server_key.pem -out server_cert.pem -subj "/CN=localhost"
```

## Generating a client certificate, expiring in 10 years
```
cd client-registry/server/clientCertificates
openssl req -newkey rsa:4096 -keyout openmrs_key.pem -out openmrs_csr.pem -nodes -subj "/CN=openmrs"
openssl x509 -req -in openmrs_csr.pem -CA ../serverCertificates/server_cert.pem -CAkey ../serverCertificates/server_key.pem -out openmrs_cert.pem -set_serial 01 -days 3650
openssl pkcs12 -export -in openmrs_cert.pem -inkey openmrs_key.pem -out openmrs.p12 -passout env:P12_PASSWORD
```

## Renewing the certificates with the existing keys
```
cd client-registry/server/serverCertificates
openssl req -new -x509 -days 3650 -key server_key.pem -out server_cert.pem -subj "/CN=localhost"
cd ../clientCertificates
openssl x509 -req -in openmrs_csr.pem -CA ../serverCertificates/server_cert.pem -CAkey ../serverCertificates/server_key.pem -out openmrs_cert.pem -set_serial 01 -days 3650
openssl pkcs12 -export -in openmrs_cert.pem -inkey openmrs_key.pem -out openmrs.p12 -passout env:P12_PASSWORD
```
