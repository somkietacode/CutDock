# Procédure de release — CutDock

Package npm : [`cutdock`](https://www.npmjs.com/package/cutdock) · Repo : `somkietacode/CutDock` · Workflow : `.github/workflows/release.yml`

---

## 1. Pré-requis (une seule fois)

### 1.1 Secret `NPM_TOKEN`

1. Se connecter sur [npmjs.com → Access Tokens](https://www.npmjs.com/settings/~votre-compte~/tokens).
2. **Generate New Token → Granular Access Token** :
   - Permissions : **Read and write** sur le package `cutdock` (ou `All packages` pour le premier publish).
   - **Bypass 2FA for automation** : coché (sinon la publication CI échoue en `E401/EOTP`).
   - Expiration : noter la date (renouvellement avant expiration).
3. Copier le token (`npm_...`).
4. GitHub → **Settings → Secrets and variables → Actions → New repository secret** :
   - Nom : `NPM_TOKEN`
   - Valeur : le token
5. Créer l'environnement protégé : **Settings → Environments → New environment → `npm-publish`**
   (optionnel : règle "Required reviewers" pour validation humaine avant publication).

> Alternative sans token : **Trusted Publishing** npm (OIDC). Dans npm → package → *Trusted Publisher*,
> déclarer `somkietacode/CutDock` + workflow `release.yml` + environnement `npm-publish`.
> La publication utilise alors `id-token: write` uniquement.

### 1.2 Propriété du package

```bash
npm owner ls cutdock   # vérifier que le compte de publication figure dans la liste
```

---

## 2. Publier une version

### 2.1 Bump de version

`package.json.version` est la **source de vérité** : le tag doit correspondre exactement (sans le `v`).

```bash
git checkout main
git pull --ff-only
npm version patch --no-git-tag-version   # ou minor / major
```

Mettre aussi à jour, si concernés :
- `manifest.json` → `version` (bundle `.mcpb`)
- mentions de version dans `README.md`

Commit et push :

```bash
git add package.json package-lock.json manifest.json README.md
git commit -m "chore(release): v0.1.1"
git push origin main
```

### 2.2 Créer et pousser le tag

```bash
git tag -a v0.1.1 -m "CutDock v0.1.1"
git push origin v0.1.1
```

Le push du tag déclenche `.github/workflows/release.yml` :

| Job | Contenu |
| :--- | :--- |
| `verify` | checkout → setup-node 20 + cache npm → npm@^11 → ffmpeg → `npm ci` → **garde version tag/package.json** → `npm run typecheck` → `npx tsx --test tests/*.test.ts` → `npm run build` |
| `publish-npm` | `npm publish --provenance --access public` (`NODE_AUTH_TOKEN`, `id-token: write`) |
| `github-release` | `gh release create <tag> --generate-notes` (`GH_TOKEN`, `contents: write`) |

**Garde-fou :** si `package.json.version` ≠ `github.ref_name` sans le `v`, le job `verify` échoue et **rien n'est publié**.

### 2.3 Relance manuelle

`workflow_dispatch` permet de relancer une publication sur un **tag existant**
(sélectionner le ref `vX.Y.Z` dans l'UI). Utile si le run a échoué pour une cause réseau —
**pas** si la version est déjà publiée (`E409 Conflict`).

---

## 3. Vérifications post-publication

```bash
npm view cutdock version
npm view cutdock dist.attestations
npm view cutdock dist.tarball dist.integrity

npx -y cutdock@latest --help
```

Côté GitHub :

```bash
gh release view v0.1.1
gh run list --workflow=release.yml --limit 3
```

Contrôles manuels :
- [ ] GitHub Release créée, notes générées, asset `.mcpb` attaché si présent.
- [ ] Provenance Sigstore visible sur la page npm de la version.
- [ ] Badge npm du README à jour.
- [ ] CHANGELOG / issues closes.

---

## 4. Rollback

### 4.1 Version défectueuse mais réparable

Préférer **deprecate** (le code reste installable, mais signalé) :

```bash
npm deprecate cutdock@0.1.1 "Version cassée — utiliser >=0.1.2"
```

### 4.2 Moins de 72 h après publication

```bash
npm unpublish cutdock@0.1.1 --force
```

Risque : casse les lockfiles épinglés sur `0.1.1`. Republier immédiatement une version correcte.

### 4.3 Au-delà de 72 h

1. `unpublish` **interdit** si la version est transitivement une dépendance.
2. Publier un **hotfix** (`0.1.2`, section 2).
3. `npm deprecate cutdock@0.1.1 "…"`.
4. Marquer la release GitHub en pre-release si nécessaire :

```bash
gh release edit v0.1.1 --prerelease
```

### 4.4 Rollback du tag

```bash
git tag -d v0.1.1
git push origin :refs/tags/v0.1.1
```

> ⚠️ Supprimer un tag ne « dé-publie » **rien** sur npm. Toujours coupler avec `deprecate` / `unpublish`.

---

## 5. Rappels sécurité

- **Jamais** de token en clair dans une PR, un log, ce fichier ou `package.json`.
- `NODE_AUTH_TOKEN` n'est injecté que sur l'étape `npm publish`.
- Permissions minimales par job : `contents: read` par défaut, `id-token: write` (publish), `contents: write` (release).
- Token npm granulaire, scopé au package `cutdock`, avec expiration.
