# mini-deployment

Microservice latihan (NestJS + Svelte + PostgreSQL) yang di-deploy ke AWS dengan dua jalur:

1. **EC2 + Docker Compose** (CI/CD lewat GitHub Actions + SSM)
2. **EKS + Helm + ArgoCD** (GitOps)

Dokumen ini adalah **runbook**: gambaran sistem, prosedur harian, cara membangun ulang dari nol, dan troubleshooting.

> Ganti placeholder `<ACCOUNT_ID>`, `<DOMAIN>`, `<INSTANCE_ID>`, `<akunid>` dengan nilai milikmu. Jangan pernah menaruh secret asli di file ini.

---

## 1. Arsitektur

### Aplikasi

| Service | Port | Health | Keterangan |
|---|---|---|---|
| web | 8080 | `/` | Svelte statis di nginx (non-root), meneruskan `/api/` ke gateway |
| gateway | 3000 | `/api/health` | Pintu masuk API, global prefix `/api` |
| product | 3001 | `/health` | Service produk |
| order | 3002 | `/health` | Service order |
| postgres | 5432 | `pg_isready` | Database |

Alur request: `Browser -> Cloudflare -> (EC2:443 | ALB) -> web(nginx) -> /api -> gateway -> product/order -> postgres`

Hanya `web` yang terekspos. Service lain hanya terjangkau lewat network internal (Docker network / Service Kubernetes).

### Jalur deploy

```
Developer -> PR -> merge main -> CI build+scan+push image (tag = git SHA)
          -> git tag <service>-vX.Y.Z
                -> CI build+push image (tag = X.Y.Z)
                     |- Jalur EC2: deploy.yml -> SSM -> deploy/deploy.sh
                     '- Jalur EKS: update tag di repo GitOps -> ArgoCD sync
```

---

## 2. Struktur repo

```
.
├── apps/                 # gateway, product, order, web (masing-masing punya Dockerfile + package.json)
├── deploy/               # deploy.sh, backup.sh (dikirim ke server lewat SSM)
├── docker-compose.yml    # stack untuk EC2 (image dari ECR)
├── infra/                # Terraform produksi EC2 (state: mini/prod)
├── infra-lab/            # Terraform server latihan Ansible (state: mini/lab, bebas destroy)
├── infra-eks/            # Terraform EKS (state: mini/eks, destroy setelah sesi)
├── ansible/              # site.yml, ansible.cfg (jalankan dari WSL)
├── k8s/                  # manifest mentah: kind-config, postgres, storageclass, external-secrets
├── .github/workflows/    # ci.yml, deploy.yml, terraform.yml
└── docs/                 # catatan tambahan
```

Repo terpisah **`mini-deployment-gitops`** berisi `helm/mini/` dan `argocd/` (dibaca ArgoCD; tag image diubah oleh CI).

---

## 3. Konvensi

| Hal | Aturan |
|---|---|
| Nama service | `gateway`, `product`, `order`, `web` (samakan di folder, repo ECR, tag git, regex `deploy.sh`, key Helm) |
| Repo ECR | `min-dep/<service>`, tag **immutable**, scan on push |
| Tag image | SHA pendek (build di `main`) dan semver (`X.Y.Z`, dari git tag) |
| Git tag rilis | `<service>-vX.Y.Z`, satu tag = satu service |
| Region | `ap-southeast-1` |
| Secret | Hanya di SSM Parameter Store `/mini/prod/*`, tidak pernah di Git/image |
| Tag image tidak boleh diubah | Ada yang salah = naikkan versi, jangan pindahkan tag |

---

## 4. Prasyarat lokal

| Alat | Dipakai untuk | Di mana |
|---|---|---|
| AWS CLI v2 + Session Manager plugin | Semua operasi AWS, akses server | PowerShell |
| Terraform (>= 1.10) | `infra*/` | PowerShell |
| Docker Desktop | Build, kind | Windows |
| kubectl, helm, kind, k9s | Kubernetes | PowerShell |
| Ansible | Konfigurasi server | **WSL saja** |
| Git | | |

Di PowerShell, `curl` adalah alias; pakai `curl.exe`. Cek IP publik: `(Invoke-RestMethod https://api.ipify.org)`.

---

## 5. CI/CD

### 5.1 Workflow

| File | Pemicu | Isi |
|---|---|---|
| `ci.yml` | PR, push `main`, push tag `*-v*` | `detect` (service yang berubah) -> `build` (lint, test, build, Trivy, push ECR) -> `ci-ok` -> `deploy` / `update-gitops` (hanya tag) |
| `deploy.yml` | Dipanggil `ci.yml` atau manual (Run workflow) | Kirim `deploy.sh` + `docker-compose.yml` ke EC2 lewat SSM |
| `terraform.yml` | PR yang mengubah `infra/**` | `fmt`, `validate` |

### 5.2 Autentikasi AWS dari GitHub

OIDC, tanpa access key. Role `GithubMiniDeployment`, trust policy memakai `sub` berformat ber-ID:
`repo:<owner>@<owner_id>/<repo>@<repo_id>:*`.

Variabel repo (Settings -> Variables): `AWS_ROLE_ARN`, `AWS_REGION`, `EC2_INSTANCE_ID`.
Secret repo: `GITOPS_DEPLOY_KEY` (deploy key tulis ke repo GitOps).

Izin role GitHub: push/pull ECR (`min-dep/*`, termasuk `GetDownloadUrlForLayer` dan `BatchGetImage`), `ssm:SendCommand` (dibatasi tag `Name=tf-mini-server`), `ssm:GetCommandInvocation`.

### 5.3 Branch protection

Ruleset `protect-main`: wajib PR, wajib status check `ci-ok`, blok force-push dan hapus. Ruleset tag `*-v*`: tidak boleh update/hapus.

`ci-ok` gagal bila `detect` bukan `success` atau `build` bukan `success/skipped`.

---

## 6. Prosedur harian

### 6.1 Perubahan kode

```bash
git checkout -b fix/nama-perubahan
# ubah kode, tes lokal (npm run start:dev)
git commit -am "fix: ..."
git push -u origin fix/nama-perubahan
# buka PR, tunggu ci-ok hijau, merge
```

Merge ke `main` hanya membangun image (tag SHA). **Tidak ada deploy.**

### 6.2 Rilis satu service

```bash
git checkout main && git pull
git tag -a product-v0.3.1 -m "product 0.3.1"
git push origin product-v0.3.1
```

Beberapa service: push tag satu per satu, urutan **penyedia dulu, konsumen belakangan** (product/order -> gateway -> web). Perubahan breaking dilakukan bertahap (expand and contract).

### 6.3 Salah tag

- Image belum ada di ECR: hapus tag git (lokal + remote) lalu buat ulang.
- Image sudah ada: **naikkan versi** (mis. 0.3.2). Jangan memindahkan tag.

### 6.4 Rollback (EC2)

Actions -> **Deploy** -> Run workflow -> pilih service dan tag lama yang sehat. Tanpa build ulang.

`deploy.sh` juga rollback otomatis (`.env` dan compose dikembalikan) bila `up --wait` gagal.

### 6.5 Rollback (EKS)

`git revert` commit `gitops: <service> -> <versi>` di repo GitOps, push. ArgoCD mengembalikan.

---

## 7. Server EC2 (produksi)

Dibuat oleh `infra/` (VPC `10.30.0.0/16`, SG, IAM, EC2 `t3.small`, Ubuntu 24.04, tanpa key pair, akses lewat SSM).

### 7.1 Akses

```powershell
aws ssm start-session --target <INSTANCE_ID> --region ap-southeast-1
sudo -i
```

Port 22 **tidak dibuka**. Di server, folder aplikasi: `/home/ubuntu/app` (`docker-compose.yml`, `.env`, `certs/`), skrip: `/opt/deploy/`.

### 7.2 Isi `.env` di server (non-rahasia)

```
REGISTRY=<ACCOUNT_ID>.dkr.ecr.ap-southeast-1.amazonaws.com/min-dep   # sesuaikan dengan compose
WEB_TAG=...
GATEWAY_TAG=...
PRODUCT_TAG=...
ORDER_TAG=...
```

`DB_*` **tidak** ada di `.env`; ditarik dari SSM saat `deploy.sh` berjalan.

### 7.3 Secret di SSM Parameter Store

| Parameter | Isi |
|---|---|
| `/mini/prod/DB_USER`, `DB_PASSWORD`, `DB_NAME` | Kredensial database |
| `/mini/prod/TLS_CERT`, `TLS_KEY` | Cloudflare Origin Certificate (SecureString, tier Advanced) |

Role EC2 hanya boleh membaca `/mini/prod/*`.

### 7.4 Operasi manual di server

Karena `DB_*` tidak di `.env`, jangan jalankan `docker compose up` mentah. Gunakan `deploy.sh` atau ekspor variabel dari SSM dulu.

```bash
docker compose ps
docker compose logs --tail=50 gateway
```

### 7.5 HTTPS dan Cloudflare

- DNS: record A `<subdomain>` -> public IP EC2 (proxied). **IP berubah bila instance stop/start**, perbarui record.
- Mode SSL Cloudflare: **Full (strict)**, Always Use HTTPS aktif.
- nginx di container `web`: 8080 redirect, 8443 TLS dengan Origin Certificate di `/home/ubuntu/app/certs/` (`cert.pem` 644, `key.pem` 640 grup 101).
- Security Group: 443 hanya dari prefix list IP Cloudflare (dikelola Terraform, diambil dari `https://www.cloudflare.com/ips-v4`).
- Error 522: SG/prefix list/IP salah. Error 521: tidak ada yang listen di 443.

### 7.6 Akses database dari laptop (TablePlus/VS Code)

Postgres dipublikasikan hanya ke `127.0.0.1:5432` server. Buka tunnel SSM:

```powershell
aws ssm start-session --target <INSTANCE_ID> `
  --document-name AWS-StartPortForwardingSession `
  --parameters "portNumber=5432,localPortNumber=5433" `
  --region ap-southeast-1
```

Klien konek ke `127.0.0.1:5433` (tanpa "Over SSH"). Jangan menjalankan aplikasi dev dengan `synchronize` aktif ke database produksi; sebaiknya pakai user read-only.

---

## 8. Backup dan restore

| Lapis | Cara |
|---|---|
| Snapshot EBS | Data Lifecycle Manager, volume bertag `Backup=true`, harian, simpan 7 |
| `pg_dump` ke S3 | Cron di server: `/opt/deploy/backup.sh`, bucket `mini-deployment-backup-yogarp` |

Cron (UTC; 19:00 UTC = 02:00 WIB):

```
0 19 * * * /opt/deploy/backup.sh >> /home/ubuntu/backup.log 2>&1
```

`backup.sh` membaca kredensial dari environment container Postgres, memvalidasi dump (harus memuat `CREATE TABLE` dan ukuran wajar) sebelum upload. Cron dipasang manual (atau lewat Ansible).

### Verifikasi rutin

```bash
tail -n 30 ~/backup.log
aws s3 ls s3://mini-deployment-backup-yogarp/postgres/ --human-readable --region ap-southeast-1
```

### Restore

```bash
# database harus kosong / tujuan yang benar. Dump memakai --clean --if-exists (menimpa tabel).
aws s3 cp s3://mini-deployment-backup-yogarp/postgres/<file>.sql.gz - --region ap-southeast-1 \
  | gunzip \
  | docker exec -i app-postgres-1 sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

Latih restore ke database uji (`app_test`) secara berkala. Backup yang belum pernah di-restore belum bisa dipercaya.

---

## 9. Terraform

| Folder | Isi | `destroy`? |
|---|---|---|
| `infra/` | Produksi EC2: VPC, SG, prefix list, IAM, EC2 | **Berbahaya.** Hapus server dan data. Pertimbangkan `prevent_destroy` + `ignore_changes = [ami, user_data]` |
| `infra-lab/` | Server latihan Ansible | Bebas |
| `infra-eks/` | VPC + EKS + node group + Pod Identity | Wajib setelah sesi (biaya) |

State di S3 `mini-deployment-tfstate-<akunid>`, key berbeda per stack, `use_lockfile = true`.

Alur: `terraform init` -> `fmt` -> `validate` -> `plan` (baca!) -> `apply`.

Jangan commit: `.terraform/`, `*.tfstate*`, `*.tfvars` berisi rahasia/IP. Commit `.terraform.lock.hcl`.

---

## 10. Ansible (server latihan)

Jalankan dari **WSL**:

```bash
cd ansible
export ANSIBLE_CONFIG="$PWD/ansible.cfg"     # folder /mnt/d dianggap world-writable
ansible lab -m ping
ansible-playbook site.yml --check --diff     # simulasi dulu
ansible-playbook site.yml
```

`site.yml`: paket dasar, Docker, folder aplikasi, `backup.sh` + cron, sertifikat dari SSM. Run kedua harus `changed=0` (idempotent). Private key SSH disalin ke `~/.ssh` WSL (`chmod 600`, hapus CRLF dengan `sed -i 's/\r$//'`). `inventory.ini` tidak di-commit.

---

## 11. Kubernetes lokal (kind)

```powershell
kind create cluster --config k8s/kind-config.yaml     # port 8080 -> 80, label ingress-ready
kubectl apply -f https://kind.sigs.k8s.io/examples/ingress/deploy-ingress-nginx.yaml
# Secret dibuat manual (tidak di Git)
kubectl create secret generic db-secret --from-literal=...
kubectl apply -f k8s/postgres.yaml
docker pull <image>; kind load docker-image <image> --name mini
helm upgrade --install mini helm/mini
```

Akses: `http://localhost:8080`. Migrasi: `port-forward svc/postgres 5433:5432` lalu `npm run migration:run` di tiap service (dari source, karena image prod tidak berisi ts-node/npm).

Catatan: Docker Desktop harus menyala. Selalu cek konteks: `kubectl config current-context` (`kind-mini` vs `mini-eks`).

Konfigurasi nginx `web` di cluster diberikan lewat ConfigMap `web-nginx` (tanpa TLS), karena TLS ditangani Ingress/ALB.

---

## 12. EKS + ArgoCD (runbook sesi)

**Biaya berjalan sejak apply** (control plane, node, NAT, ALB). Kerjakan dalam satu sesi, lalu destroy.

### 12.1 Bangun

```powershell
cd infra-eks
terraform apply -var "my_ip_cidr=<IP>/32"          # ~15 menit
aws eks update-kubeconfig --name mini-eks --region ap-southeast-1
kubectl config current-context
kubectl get nodes
```

Urutan setelahnya (cluster baru selalu kosong):

1. `kubectl apply -f k8s/storageclass-gp3.yaml` (EKS tidak punya StorageClass default)
2. Pasang AWS Load Balancer Controller (Helm, `vpcId` = VPC **baru**) dan External Secrets Operator (`installCRDs=true`), masing-masing dengan role Pod Identity dari Terraform
3. `kubectl apply -f k8s/external-secrets.yaml` (`ClusterSecretStore` + 3 `ExternalSecret` dari SSM)
4. `kubectl apply -f k8s/postgres.yaml`
5. Migrasi tabel lewat port-forward
6. Pasang ArgoCD (`kubectl apply -n argocd --server-side -f .../install.yaml`), lalu `kubectl apply -f argocd/mini-app.yaml`
7. Ambil alamat ALB: `kubectl get ingress` (alamat berubah tiap siklus)

### 12.2 Hal yang pernah menyebabkan masalah

| Gejala | Penyebab / solusi |
|---|---|
| Addon `aws-ebs-csi-driver` timeout | Controller tanpa kredensial (IMDS 401). Beri role via Pod Identity, restart controller |
| PVC Pending "no storage class" | Buat StorageClass gp3 default, buat ulang PVC |
| `Too many pods` | Batas Pod per node (`t3.medium` ~17). Kurangi replika atau tambah node |
| ALB tidak terbentuk, "couldn't auto-discover subnets" | `vpcId` controller salah/lama, atau tag `kubernetes.io/role/elb` hilang |
| `IngressClass nginx not found` | Ingress masih berclass `nginx`; di EKS pakai `alb` lewat `values-eks.yaml` |
| `kubectl` timeout | IP berubah dari `my_ip_cidr`, atau kubeconfig lama |
| ArgoCD `app path does not exist` | `repoURL`/`path`/branch salah, atau folder belum di-push ke repo GitOps |
| `no matches for kind ExternalSecret` | ESO/CRD belum terpasang, atau versi API (`v1` vs `v1beta1`) |

### 12.3 Bersihkan (urutan wajib)

```powershell
kubectl config current-context                    # harus mini-eks
kubectl delete -f argocd/mini-app.yaml
kubectl delete ingress --all
kubectl get svc -A | findstr LoadBalancer         # harus kosong
helm uninstall aws-load-balancer-controller -n kube-system
cd infra-eks
terraform destroy -var "my_ip_cidr=<IP>/32"
```

Lalu cek console: ALB, NAT Gateway, Elastic IP, volume EBS `available`, cluster EKS harus kosong. Cek Billing keesokan harinya.

---

## 13. GitOps

- Repo `mini-deployment-gitops`: `helm/mini/` (chart, `values.yaml`, `values-eks.yaml`) dan `argocd/mini-app.yaml`.
- ArgoCD: `automated`, `prune`, `selfHeal`. Perubahan manual di cluster dikembalikan sesuai Git.
- Rilis: push tag `<service>-vX.Y.Z` -> CI membangun image -> job `update-gitops` mengubah tag di `values-eks.yaml` (lewat `yq`, divalidasi hanya satu file berubah) -> ArgoCD sync.
- Kredensial CI ke repo GitOps: deploy key tulis (`GITOPS_DEPLOY_KEY`). Peningkatan: GitHub App (token pendek umur).
- Secret tidak ada di Git: Secret dibuat oleh External Secrets dari SSM.

### Helm chart

`templates/service-app.yaml` memakai `range` atas `.Values.services` (satu template untuk gateway/product/order). Aturan penting:

- Semua nilai ConfigMap/env harus string (`"3001"`)
- `strategy` sejajar dengan `replicas` (bukan di `template.spec`)
- Container: `containerPort`; Service: `port` / `targetPort`
- File chart: `Chart.yaml` (C kapital) dan `values.yaml` (huruf kecil)

---

## 14. Observability (kind)

```powershell
helm upgrade --install monitoring prometheus-community/kube-prometheus-stack -n monitoring --create-namespace -f monitoring-values.yaml
helm upgrade --install loki grafana/loki -n monitoring -f loki-values.yaml          # SingleBinary
helm upgrade --install alloy grafana/alloy -n monitoring -f alloy-values.yaml       # pengirim log
```

| Komponen | Fungsi |
|---|---|
| Prometheus + ServiceMonitor | Scrape `/metrics` tiap service (label `release: monitoring`, port Service bernama `http`) |
| Grafana | Dasbor; Prometheus satu-satunya data source default, Loki lewat `additionalDataSources` |
| PrometheusRule | Alarm (mis. Deployment tanpa replika tersedia) |
| Loki 3.x + Alloy | Log terpusat (Promtail sudah usang) |

Akses: `kubectl port-forward svc/monitoring-grafana -n monitoring 3001:80`, Prometheus `svc/monitoring-kube-prometheus-prometheus 9090`.

Catatan:
- Seragamkan `/metrics` di luar prefix `/api` (`setGlobalPrefix('api', { exclude: ['metrics'] })`). Jangan ekspos `/metrics` ke internet.
- Hanya satu data source `isDefault: true`, kalau tidak Grafana crash saat provisioning.
- Alarm `up == 0` tidak menyala bila target hilang (scale 0); pakai `kube_deployment_status_replicas_available == 0`.

---

## 15. Troubleshooting umum

| Gejala | Cek |
|---|---|
| `Not authorized to perform sts:AssumeRoleWithWebIdentity` | `sub` di trust policy (format dengan ID), `permissions: id-token: write` |
| Matrix `fromJson` kosong / `setup-node` gagal | Output `detect`; pastikan `[]` (bukan `[""]`) dan lockfile ter-commit |
| ECR `tag ... cannot be overwritten` | Tag immutable; naikkan versi. Pastikan `flavor: latest=false` |
| ECR `denied ... GetDownloadUrlForLayer` | Tambahkan ke policy role GitHub |
| SSM `trap: ERR: bad trap` | SSM memakai `sh`; panggil skrip dengan `bash` |
| SSM `Value '[]' at instanceIds` | `EC2_INSTANCE_ID` kosong (harus Variable, bukan Secret) |
| `docker compose pull`: token expired | Login ECR ulang (token 12 jam) |
| nginx `cannot load certificate ... Permission denied` | Izin `key.pem` (grup 101, 640) |
| `502 Downstream service is unavailable` | Nama/port service tujuan di env gateway |
| `503 Downstream service is not configured` | Env URL gateway kosong/nama key tidak cocok |
| `relation "..." does not exist` | Tabel belum dibuat (migrasi/restore) |
| Pod Ready=false, log bersih | Readiness probe (path/port), `kubectl describe pod` |
| Pod tidak membaca ConfigMap baru | `kubectl rollout restart deploy/<nama>` |
| Trivy menemukan celah di `node-pkg` | npm bawaan image; hapus npm dari stage runtime atau naikkan base image |
| Backup ~371 byte | `pg_dump` gagal/DB salah; validasi di `backup.sh` menolaknya |

---

## 16. Checklist biaya

Setelah sesi apa pun:

- [ ] `infra-eks` sudah `destroy`, console bersih (ALB, NAT, EIP, volume EBS)
- [ ] `infra-lab` sudah `destroy`
- [ ] EC2 yang tidak dipakai dimatikan (EBS dan public IPv4 tetap ditagih saat stop)
- [ ] AWS Budgets aktif
- [ ] Tidak ada `*.pem`, `*.key`, `.env`, `*.tfstate`, `*.tfvars` rahasia di Git

---

## 17. Utang teknis

| Prioritas | Item |
|---|---|
| Tinggi | StorageClass dan addon EKS masuk Terraform |
| Tinggi | Migrasi database sebagai Job (hook ArgoCD), image prod berisi CLI TypeORM |
| Sedang | HTTPS di ALB (ACM), domain, ExternalDNS |
| Sedang | Postgres ke RDS |
| Sedang | Deploy key -> GitHub App |
| Sedang | Dependabot ringan, release-please |
| Sedang | Rotasi password DB, pindahkan `key.pem` hanya ke SSM |
| Lanjut | NetworkPolicy, Pod security, HPA, PodDisruptionBudget, resource requests/limits |
| Lanjut | Pin GitHub Actions ke SHA, prevent_destroy pada EC2 produksi |
