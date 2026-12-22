/**
 * pgeon's mark: a pigeon in flight, on its own. The name only joins it on the
 * splash screen. The artwork is four shapes that overlap, so anything see-through
 * has to fade the whole drawing rather than its colour.
 */
export function Mark({ size, className }: { size: number; className?: string }) {
  return (
    <svg className={className} height={size} viewBox="139 55 277 425" fill="currentColor" aria-hidden>
      <Bird />
    </svg>
  );
}

function Bird() {
  return (
    <>
      <path d="M246 55 C215 102 208 150 226 187 C242 222 274 247 306 260 C279 275 253 276 229 263 C190 242 158 208 151 157 C130 206 139 265 169 304 C197 340 245 357 281 342 C313 329 330 295 316 269 C302 243 274 226 258 204 C239 178 232 139 246 55Z" />
      <path d="M151 157 C157 210 185 247 225 263 C250 274 278 273 306 260 C327 246 345 224 372 224 C389 224 405 233 416 248 C392 238 379 251 377 271 C374 297 389 325 381 352 C370 390 336 419 294 424 C321 398 333 373 329 345 C324 311 296 293 270 288 C227 280 189 261 166 227 C151 205 145 181 151 157Z" />
      <path d="M306 260 C329 243 349 221 372 224 C388 226 402 235 416 248 C396 247 389 262 392 283 C398 316 410 348 393 379 C376 411 339 430 291 431 C322 412 344 388 350 361 C357 327 337 291 306 260Z" />
      <path d="M291 431 C257 461 224 476 185 480 C222 459 241 433 259 408 C277 416 300 418 321 410 C312 419 301 426 291 431Z" />
    </>
  );
}

/** The sidebar card's picture: the mark among circles on a ruled ground. */
export function CardArt() {
  return (
    <svg className="card-art" viewBox="0 0 198 104" fill="none" stroke="currentColor" aria-hidden>
      <path className="is-faint" d="M0 23.5H198M0 80.5H198M12.5 0V104M41.5 0V104M69.5 0V104M99 0V104M127.5 0V104M157 0V104M185.5 0V104" />
      <circle cx="41" cy="52" r="28.5" />
      <ellipse cx="142" cy="52" rx="14.4" ry="28.5" />
      <ellipse cx="171" cy="52" rx="14.4" ry="28.5" />
      <g className="is-bright" transform="translate(61.8 16.1) scale(.134)">
        <Bird />
      </g>
    </svg>
  );
}
