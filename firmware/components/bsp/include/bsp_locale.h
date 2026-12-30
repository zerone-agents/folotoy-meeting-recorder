#pragma once

/* Select at compile time so format strings stay literals and the unused
 * translation never occupies flash. Unconfigured and host builds use Chinese. */
#ifndef BSP_ENGLISH
#define BSP_ENGLISH 0
#endif
#if BSP_ENGLISH
#define BSP_LANG(zh, en) en
#else
#define BSP_LANG(zh, en) zh
#endif
