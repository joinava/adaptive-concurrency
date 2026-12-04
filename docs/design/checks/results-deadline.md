## Light load
classes (p, values by age)=[(0.25, [10.0, 9.17, 8.33, 4.17]), (0.25, [4.0, 3.79, 3.58, 3.37, 3.16, 2.11, 1.05])] w=1
states=81920 room that the requests leave=0.50 best policy cost=1.8282

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| requests first: earliest expiry | 2.2773 | 24.56% |
| requests first: earliest due time | 2.2786 | 24.63% |
| requests first: importance, then earliest expiry | 2.2750 | 24.44% |
| requests first: loss of one step | 2.2772 | 24.56% |
| all by slope: loss of one step against w*h | 2.5317 | 38.48% |
| loss of one step against net rate, price from the load (2.0) | 1.9088 | 4.41% |
| mean loss over 1 steps against net rate, fitted price (2) | 1.9088 | 4.41% |
| mean loss over 2 steps against net rate, fitted price (1) | 1.8845 | 3.08% |
| mean loss over 3 steps against net rate, fitted price (0.5) | 1.8566 | 1.55% |
| mean loss over 6 steps against net rate, fitted price (0.25) | 1.8378 | 0.52% |
| mean loss over 12 steps against net rate, fitted price (1) | 1.8417 | 0.74% |
| mean loss over 1 steps, keep test, fitted price (2) | 1.9016 | 4.01% |
| mean loss over 3 steps, keep test, fitted price (0.5) | 1.8566 | 1.55% |
| mean loss over 6 steps, keep test, fitted price (0.25) | 1.8378 | 0.52% |

## Near the limit
classes (p, values by age)=[(0.4, [10.0, 9.17, 8.33, 4.17]), (0.4, [4.0, 3.79, 3.58, 3.37, 3.16, 2.11, 1.05])] w=1
states=81920 room that the requests leave=0.20 best policy cost=2.8007

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| requests first: earliest expiry | 8.3945 | 199.73% |
| requests first: earliest due time | 8.4321 | 201.08% |
| requests first: importance, then earliest expiry | 7.6245 | 172.24% |
| requests first: loss of one step | 8.0394 | 187.06% |
| all by slope: loss of one step against w*h | 3.7993 | 35.66% |
| loss of one step against net rate, price from the load (12.5) | 3.9093 | 39.58% |
| mean loss over 1 steps against net rate, fitted price (2) | 3.5168 | 25.57% |
| mean loss over 2 steps against net rate, fitted price (1) | 3.1723 | 13.27% |
| mean loss over 3 steps against net rate, fitted price (0.5) | 2.9277 | 4.54% |
| mean loss over 6 steps against net rate, fitted price (0.25) | 2.8232 | 0.81% |
| mean loss over 12 steps against net rate, fitted price (1) | 2.8477 | 1.68% |
| mean loss over 1 steps, keep test, fitted price (4) | 2.9352 | 4.81% |
| mean loss over 3 steps, keep test, fitted price (0.5) | 2.9277 | 4.54% |
| mean loss over 6 steps, keep test, fitted price (0.25) | 2.8232 | 0.81% |

## Overload
classes (p, values by age)=[(0.5, [10.0, 9.17, 8.33, 4.17]), (0.6, [4.0, 3.79, 3.58, 3.37, 3.16, 2.11, 1.05])] w=1
states=81920 room that the requests leave=-0.10 best policy cost=3.9817

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| requests first: earliest expiry | 38.1195 | 857.36% |
| requests first: earliest due time | 38.7066 | 872.11% |
| requests first: importance, then earliest expiry | 32.6260 | 719.39% |
| requests first: loss of one step | 34.4685 | 765.67% |
| all by slope: loss of one step against w*h | 5.1804 | 30.11% |
| mean loss over 1 steps against net rate, fitted price (0.5) | 5.2295 | 31.34% |
| mean loss over 2 steps against net rate, fitted price (1) | 4.6275 | 16.22% |
| mean loss over 3 steps against net rate, fitted price (0.25) | 4.1711 | 4.76% |
| mean loss over 6 steps against net rate, fitted price (0.25) | 4.0163 | 0.87% |
| mean loss over 12 steps against net rate, fitted price (2) | 4.0438 | 1.56% |
| mean loss over 1 steps, keep test, fitted price (4) | 4.1325 | 3.79% |
| mean loss over 3 steps, keep test, fitted price (0.25) | 4.1711 | 4.76% |
| mean loss over 6 steps, keep test, fitted price (0.25) | 4.0163 | 0.87% |

## Overload, heavy refresh
classes (p, values by age)=[(0.5, [10.0, 9.17, 8.33, 4.17]), (0.6, [4.0, 3.79, 3.58, 3.37, 3.16, 2.11, 1.05])] w=5
states=81920 room that the requests leave=-0.10 best policy cost=10.4833

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| requests first: earliest expiry | 179.8463 | 1615.54% |
| requests first: earliest due time | 180.4334 | 1621.14% |
| requests first: importance, then earliest expiry | 158.4930 | 1411.86% |
| requests first: loss of one step | 166.6507 | 1489.67% |
| all by slope: loss of one step against w*h | 12.4000 | 18.28% |
| mean loss over 1 steps against net rate, fitted price (1.25) | 11.9000 | 13.51% |
| mean loss over 2 steps against net rate, fitted price (1.25) | 10.9526 | 4.48% |
| mean loss over 3 steps against net rate, fitted price (1.25) | 10.5548 | 0.68% |
| mean loss over 6 steps against net rate, fitted price (1.25) | 10.4833 | 0.00% |
| mean loss over 12 steps against net rate, fitted price (2.5) | 10.7628 | 2.67% |
| mean loss over 1 steps, keep test, fitted price (5) | 10.8444 | 3.44% |
| mean loss over 3 steps, keep test, fitted price (1.25) | 10.5548 | 0.68% |
| mean loss over 6 steps, keep test, fitted price (1.25) | 10.4833 | 0.00% |

## Overload, the long class is the important one
classes (p, values by age)=[(0.5, [3.0, 2.75, 2.5, 1.25]), (0.6, [12.0, 11.37, 10.74, 10.11, 9.47, 6.32, 3.16])] w=1
states=81920 room that the requests leave=-0.10 best policy cost=3.6638

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| requests first: earliest expiry | 39.8330 | 987.21% |
| requests first: earliest due time | 39.3229 | 973.29% |
| requests first: importance, then earliest expiry | 18.7085 | 410.63% |
| requests first: loss of one step | 34.1087 | 830.97% |
| all by slope: loss of one step against w*h | 5.4554 | 48.90% |
| mean loss over 1 steps against net rate, fitted price (0.25) | 5.5570 | 51.67% |
| mean loss over 2 steps against net rate, fitted price (0.25) | 4.8729 | 33.00% |
| mean loss over 3 steps against net rate, fitted price (1) | 4.4517 | 21.51% |
| mean loss over 6 steps against net rate, fitted price (0.25) | 3.6695 | 0.16% |
| mean loss over 12 steps against net rate, fitted price (2) | 3.7900 | 3.45% |
| mean loss over 1 steps, keep test, fitted price (4) | 3.7411 | 2.11% |
| mean loss over 3 steps, keep test, fitted price (4) | 3.7359 | 1.97% |
| mean loss over 6 steps, keep test, fitted price (0.25) | 3.6695 | 0.16% |

## Near the limit, the long class is the important one
classes (p, values by age)=[(0.4, [3.0, 2.75, 2.5, 1.25]), (0.4, [12.0, 11.37, 10.74, 10.11, 9.47, 6.32, 3.16])] w=1
states=81920 room that the requests leave=0.20 best policy cost=2.5807

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| requests first: earliest expiry | 8.6968 | 237.00% |
| requests first: earliest due time | 8.6377 | 234.71% |
| requests first: importance, then earliest expiry | 5.9577 | 130.86% |
| requests first: loss of one step | 8.0340 | 211.31% |
| all by slope: loss of one step against w*h | 3.8504 | 49.20% |
| loss of one step against net rate, price from the load (12.5) | 3.9861 | 54.46% |
| mean loss over 1 steps against net rate, fitted price (2) | 3.6339 | 40.81% |
| mean loss over 2 steps against net rate, fitted price (2) | 3.2609 | 26.36% |
| mean loss over 3 steps against net rate, fitted price (1) | 2.9611 | 14.74% |
| mean loss over 6 steps against net rate, fitted price (0.25) | 2.5924 | 0.45% |
| mean loss over 12 steps against net rate, fitted price (1) | 2.6091 | 1.10% |
| mean loss over 1 steps, keep test, fitted price (4) | 2.8129 | 9.00% |
| mean loss over 3 steps, keep test, fitted price (4) | 2.8130 | 9.00% |
| mean loss over 6 steps, keep test, fitted price (0.25) | 2.5924 | 0.45% |

## Cliffs: full value until the expiry, near the limit
classes (p, values by age)=[(0.4, [10.0, 10.0, 10.0, 10.0]), (0.4, [4.0, 4.0, 4.0, 4.0, 4.0, 4.0, 4.0])] w=1
states=81920 room that the requests leave=0.20 best policy cost=2.5660

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| requests first: earliest expiry | 8.1437 | 217.37% |
| requests first: earliest due time | 8.1437 | 217.37% |
| requests first: importance, then earliest expiry | 7.4595 | 190.71% |
| requests first: loss of one step | 8.1437 | 217.37% |
| all by slope: loss of one step against w*h | 3.1128 | 21.31% |
| loss of one step against net rate, price from the load (12.5) | 3.4108 | 32.92% |
| mean loss over 1 steps against net rate, fitted price (2) | 2.9402 | 14.59% |
| mean loss over 2 steps against net rate, fitted price (2) | 2.8821 | 12.32% |
| mean loss over 3 steps against net rate, fitted price (2) | 2.8311 | 10.33% |
| mean loss over 6 steps against net rate, fitted price (1) | 2.6602 | 3.67% |
| mean loss over 12 steps against net rate, fitted price (0.5) | 2.6345 | 2.67% |
| mean loss over 1 steps, keep test, fitted price (2) | 2.9402 | 14.59% |
| mean loss over 3 steps, keep test, fitted price (2) | 2.8311 | 10.33% |
| mean loss over 6 steps, keep test, fitted price (1) | 2.6602 | 3.67% |

## Cliffs: full value until the expiry, overload
classes (p, values by age)=[(0.5, [10.0, 10.0, 10.0, 10.0]), (0.6, [4.0, 4.0, 4.0, 4.0, 4.0, 4.0, 4.0])] w=1
states=81920 room that the requests leave=-0.10 best policy cost=3.7441

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| requests first: earliest expiry | 35.8767 | 858.23% |
| requests first: earliest due time | 35.8767 | 858.23% |
| requests first: importance, then earliest expiry | 31.9514 | 753.39% |
| requests first: loss of one step | 35.8767 | 858.23% |
| all by slope: loss of one step against w*h | 4.4956 | 20.07% |
| mean loss over 1 steps against net rate, fitted price (2) | 5.0619 | 35.20% |
| mean loss over 2 steps against net rate, fitted price (2) | 4.5241 | 20.83% |
| mean loss over 3 steps against net rate, fitted price (0.25) | 4.0852 | 9.11% |
| mean loss over 6 steps against net rate, fitted price (1) | 3.8381 | 2.51% |
| mean loss over 12 steps against net rate, fitted price (0.5) | 3.8048 | 1.62% |
| mean loss over 1 steps, keep test, fitted price (8) | 4.2829 | 14.39% |
| mean loss over 3 steps, keep test, fitted price (0.25) | 4.0852 | 9.11% |
| mean loss over 6 steps, keep test, fitted price (1) | 3.8381 | 2.51% |

## Cliffs, overload, the long class is the important one
classes (p, values by age)=[(0.5, [3.0, 3.0, 3.0, 3.0]), (0.6, [12.0, 12.0, 12.0, 12.0, 12.0, 12.0, 12.0])] w=1
states=81920 room that the requests leave=-0.10 best policy cost=3.3187

| Rule | Cost | Above the best policy |
| --- | --- | --- |
| requests first: earliest expiry | 36.7667 | 1007.85% |
| requests first: earliest due time | 36.7667 | 1007.85% |
| requests first: importance, then earliest expiry | 18.4544 | 456.07% |
| requests first: loss of one step | 35.7655 | 977.68% |
| all by slope: loss of one step against w*h | 4.1973 | 26.47% |
| mean loss over 1 steps against net rate, fitted price (2) | 4.6389 | 39.78% |
| mean loss over 2 steps against net rate, fitted price (0.5) | 4.2401 | 27.76% |
| mean loss over 3 steps against net rate, fitted price (0.5) | 3.9835 | 20.03% |
| mean loss over 6 steps against net rate, fitted price (0.5) | 3.5852 | 8.03% |
| mean loss over 12 steps against net rate, fitted price (0.25) | 3.3457 | 0.81% |
| mean loss over 1 steps, keep test, fitted price (4) | 3.4011 | 2.48% |
| mean loss over 3 steps, keep test, fitted price (4) | 3.4337 | 3.47% |
| mean loss over 6 steps, keep test, fitted price (4) | 3.5798 | 7.87% |

