## Base: one slot, all sizes 1
slots=1 p=0.5 c=3 request size=1 sources (weight, size)=[(1, 1), (9, 1)]
states=14931 price=32.00 best periods=[8.0, 2.67] best policy cost=24.0863

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 87.4000 | 262.86% (the grid limits this cost) |
| requests first, then harm | 26.0026 | 7.96% |
| net rate, per unit of room | 24.6519 | 2.35% |
| net rate, start only above zero | 27.9097 | 15.87% |
| net rate, not divided by size | 24.6519 | 2.35% |
| net rate w*(h-T*), per unit of room | 25.6630 | 6.55% |
| net rate at the age one step ahead | 25.2015 | 4.63% |
| net rate, start when the harm is above the waiting caused | 24.6519 | 2.35% |
| net rate, start when the harm is above the price and the waiting caused | 27.9097 | 15.87% |

## Harm levels: weights 1 and 100
slots=1 p=0.4 c=5 request size=1 sources (weight, size)=[(1, 1), (100, 1)]
states=24900 price=168.06 best periods=[18.33, 1.83] best policy cost=162.0526

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 291.9999 | 80.19% (the grid limits this cost) |
| requests first, then harm | 186.8198 | 15.28% |
| net rate, per unit of room | 167.0014 | 3.05% |
| net rate, start only above zero | 171.1394 | 5.61% |
| net rate, not divided by size | 167.0014 | 3.05% |
| net rate w*(h-T*), per unit of room | 167.1052 | 3.12% |
| net rate at the age one step ahead | 243.0000 | 49.95% |
| net rate, start when the harm is above the waiting caused | 167.0014 | 3.05% |
| net rate, start when the harm is above the price and the waiting caused | 171.1394 | 5.61% |

## Harm levels: weights 1 and 100, cheap requests
slots=1 p=0.4 c=0.5 request size=1 sources (weight, size)=[(1, 1), (100, 1)]
states=24900 price=168.06 best periods=[18.33, 1.83] best policy cost=126.6429

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 183.9999 | 45.29% |
| requests first, then harm | 186.8198 | 47.52% |
| net rate, per unit of room | 159.2104 | 25.72% |
| net rate, start only above zero | 161.6306 | 27.63% |
| net rate, not divided by size | 159.2104 | 25.72% |
| net rate w*(h-T*), per unit of room | 159.2104 | 25.72% |
| net rate at the age one step ahead | 135.0000 | 6.60% |
| net rate, start when the harm is above the waiting caused | 159.2104 | 25.72% |
| net rate, start when the harm is above the price and the waiting caused | 161.6306 | 27.63% |

## Sizes: one source has size 3
slots=1 p=0.3 c=3 request size=1 sources (weight, size)=[(1, 3), (4, 1)]
states=46541 price=14.21 best periods=[9.23, 2.67] best policy cost=16.8392

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 86.8462 | 415.74% (the grid limits this cost) |
| requests first, then harm | 19.4285 | 15.38% |
| net rate, per unit of room | 18.0681 | 7.30% |
| net rate, start only above zero | 18.7752 | 11.50% |
| net rate, not divided by size | 17.4842 | 3.83% |
| net rate w*(h-T*), per unit of room | 18.0667 | 7.29% |
| net rate at the age one step ahead | 17.2707 | 2.56% |
| net rate, start when the harm is above the waiting caused | 18.0681 | 7.30% |
| net rate, start when the harm is above the price and the waiting caused | 18.7752 | 11.50% |

## Sizes: both sources have size 2
slots=1 p=0.3 c=3 request size=1 sources (weight, size)=[(1, 2), (4, 2)]
states=62812 price=18.37 best periods=[8.57, 4.29] best policy cost=22.2874

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 90.1000 | 304.27% (the grid limits this cost) |
| requests first, then harm | 22.4638 | 0.79% |
| net rate, per unit of room | 22.5694 | 1.27% |
| net rate, start only above zero | 25.2453 | 13.27% |
| net rate, not divided by size | 22.5505 | 1.18% |
| net rate w*(h-T*), per unit of room | 22.5448 | 1.16% |
| net rate at the age one step ahead | 22.3122 | 0.11% |
| net rate, start when the harm is above the waiting caused | 22.5694 | 1.27% |
| net rate, start when the harm is above the price and the waiting caused | 25.2453 | 13.27% |

## Sizes: the heavy source is large
slots=1 p=0.3 c=3 request size=1 sources (weight, size)=[(1, 1), (6, 3)]
states=61823 price=28.05 best periods=[7.49, 5.3] best policy cost=37.3627

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 101.7143 | 172.23% (the grid limits this cost) |
| requests first, then harm | 37.8410 | 1.28% |
| net rate, per unit of room | 37.4778 | 0.31% |
| net rate, start only above zero | 41.7339 | 11.70% |
| net rate, not divided by size | 38.0174 | 1.75% |
| net rate w*(h-T*), per unit of room | 37.4091 | 0.12% |
| net rate at the age one step ahead | 37.6983 | 0.90% |
| net rate, start when the harm is above the waiting caused | 37.4778 | 0.31% |
| net rate, start when the harm is above the price and the waiting caused | 41.7339 | 11.70% |

## Sizes: requests have size 2
slots=1 p=0.25 c=4 request size=2 sources (weight, size)=[(1, 1), (4, 1)]
states=15206 price=18.00 best periods=[6.0, 3.0] best policy cost=15.7326

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 103.8000 | 559.78% (the grid limits this cost) |
| requests first, then harm | 18.9882 | 20.69% |
| net rate, per unit of room | 16.1891 | 2.90% |
| net rate, start only above zero | 18.9573 | 20.50% |
| net rate, not divided by size | 16.0388 | 1.95% |
| net rate w*(h-T*), per unit of room | 16.1891 | 2.90% |
| net rate at the age one step ahead | 18.5660 | 18.01% |
| net rate, start when the harm is above the waiting caused | 16.1891 | 2.90% |
| net rate, start when the harm is above the price and the waiting caused | 18.9573 | 20.50% |

## Sizes: costly requests, large refreshes
slots=1 p=0.3 c=20 request size=1 sources (weight, size)=[(1, 3), (2, 3)]
states=173414 price=17.84 best periods=[10.35, 7.32] best policy cost=26.9371

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 27.2611 | 1.20% |
| requests first, then harm | 26.9798 | 0.16% |
| net rate, per unit of room | 26.9752 | 0.14% |
| net rate, start only above zero | 28.9238 | 7.38% |
| net rate, not divided by size | 26.9752 | 0.14% |
| net rate w*(h-T*), per unit of room | 26.9753 | 0.14% |
| net rate at the age one step ahead | 26.9561 | 0.07% |
| net rate, start when the harm is above the waiting caused | 26.9752 | 0.14% |
| net rate, start when the harm is above the price and the waiting caused | 29.7116 | 10.30% |

## Two slots, sizes 2
slots=2 p=0.8 c=3 request size=1 sources (weight, size)=[(1, 2), (4, 2)]
states=32762 price=6.25 best periods=[5.0, 2.5] best policy cost=15.9279

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 81.9603 | 414.57% (the grid limits this cost) |
| requests first, then harm | 15.9399 | 0.07% |
| net rate, per unit of room | 16.1361 | 1.31% |
| net rate, start only above zero | 17.6500 | 10.81% |
| net rate, not divided by size | 16.1361 | 1.31% |
| net rate w*(h-T*), per unit of room | 16.1361 | 1.31% |
| net rate at the age one step ahead | 15.9888 | 0.38% |
| net rate, start when the harm is above the waiting caused | 16.4768 | 3.45% |
| net rate, start when the harm is above the price and the waiting caused | 18.1429 | 13.91% |
| net rate, refreshes hold at most m-1 slots | 17.5000 | 9.87% |
| net rate, with a test of gain against the waiting caused | 17.6500 | 10.81% |
| net rate, reserve 1 for requests, passed by a higher rank | 17.5000 | 9.87% |
| requests first, then harm, at most m-1 slots | 17.1667 | 7.78% |

## Two slots, large refreshes, costly requests
slots=2 p=0.9 c=20 request size=1 sources (weight, size)=[(1, 4), (3, 4)]
states=320750 price=12.34 best periods=[9.93, 5.74] best policy cost=29.5841

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 34.7884 | 17.59% |
| requests first, then harm | 34.4675 | 16.51% |
| net rate, per unit of room | 34.4862 | 16.57% |
| net rate, start only above zero | 32.7185 | 10.59% |
| net rate, not divided by size | 34.4862 | 16.57% |
| net rate w*(h-T*), per unit of room | 34.4910 | 16.59% |
| net rate at the age one step ahead | 34.4675 | 16.51% |
| net rate, start when the harm is above the waiting caused | 30.0000 | 1.41% |
| net rate, start when the harm is above the price and the waiting caused | 31.7143 | 7.20% |
| net rate, refreshes hold at most m-1 slots | 30.0000 | 1.41% |
| net rate, with a test of gain against the waiting caused | 31.7143 | 7.20% |
| net rate, reserve 1 for requests, passed by a higher rank | 30.0000 | 1.41% |
| requests first, then harm, at most m-1 slots | 30.0000 | 1.41% |

## Two slots, requests of size 2
slots=2 p=0.6 c=6 request size=2 sources (weight, size)=[(1, 2), (4, 1)]
states=37836 price=9.11 best periods=[6.04, 2.13] best policy cost=13.9957

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 148.9327 | 964.13% (the grid limits this cost) |
| requests first, then harm | 15.4453 | 10.36% |
| net rate, per unit of room | 14.8031 | 5.77% |
| net rate, start only above zero | 16.6588 | 19.03% |
| net rate, not divided by size | 14.5015 | 3.61% |
| net rate w*(h-T*), per unit of room | 15.1224 | 8.05% |
| net rate at the age one step ahead | 14.4379 | 3.16% |
| net rate, start when the harm is above the waiting caused | 14.7045 | 5.06% |
| net rate, start when the harm is above the price and the waiting caused | 16.6958 | 19.29% |
| net rate, refreshes hold at most m-1 slots | 15.5163 | 10.86% |
| net rate, with a test of gain against the waiting caused | 16.6914 | 19.26% |
| net rate, reserve 2 for requests, passed by a higher rank | 21.2074 | 51.53% (the grid limits this cost) |
| requests first, then harm, at most m-1 slots | 16.7741 | 19.85% |

## Three slots, large refreshes, costly requests
slots=3 p=0.9 c=20 request size=2 sources (weight, size)=[(1, 4), (3, 4)]
states=691016 price=10.37 best periods=[9.11, 5.26] best policy cost=28.6716

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| slope, per unit of room | 33.6718 | 17.44% |
| requests first, then harm | 33.4071 | 16.52% |
| net rate, per unit of room | 33.4885 | 16.80% |
| net rate, start only above zero | 31.3410 | 9.31% |
| net rate, not divided by size | 33.4885 | 16.80% |
| net rate w*(h-T*), per unit of room | 33.4885 | 16.80% |
| net rate at the age one step ahead | 33.4028 | 16.50% |
| net rate, start when the harm is above the waiting caused | 30.5233 | 6.46% |
| net rate, start when the harm is above the price and the waiting caused | 31.7143 | 10.61% |
| net rate, refreshes hold at most m-1 slots | 33.4885 | 16.80% |
| net rate, with a test of gain against the waiting caused | 31.7143 | 10.61% |
| net rate, reserve 2 for requests, passed by a higher rank | 30.0000 | 4.63% |
| requests first, then harm, at most m-1 slots | 33.4071 | 16.52% |

